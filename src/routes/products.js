import { Router } from 'express';
import { AppError, unwrap } from '../errors.js';
import { fetchAll, fetchByIds } from '../bulk.js';
import { suggestOrder } from '../shoppingList.js';
import { paged } from '../paging.js';
import { checkPhoto } from '../photos.js';
import { sameNameMessage, sameProduct } from '../productNames.js';
import {
  validate, idParam, productListQuery, barcodeLookupQuery, nameLookupQuery, movementsQuery, productCreate, productUpdate, stockAdjustment, categoryBody,
} from '../validation.js';

const manilaToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
const EXPIRY_WARNING_DAYS = 30;
const SALES_DAYS = 30;   // how far back the shopping list looks
const PRODUCT_COLS = 'id, name, barcode, category, image_path, price_centavos, sale_mode, pack_size, pack_price_centavos, stock_qty, low_stock_threshold, expiry_date, is_active, created_at, updated_at';

/** Keep only characters that are safe inside a PostgREST filter value (no commas, parens, quotes, wildcards). */
export const cleanSearch = (s) => s.replace(/[^\p{L}\p{N} .\-'&/#]/gu, '').trim();

export function productRoutes({ db, photos, mw }) {
  const r = Router();
  const { requireAuth, requireOwner } = mw;

  async function withCosts(rows) {
    if (rows.length === 0) return rows;
    const costs = unwrap(await db.from('product_costs').select('product_id, cost_centavos')
      .in('product_id', rows.map((p) => p.id)));
    const map = new Map(costs.map((c) => [c.product_id, c.cost_centavos]));
    return rows.map((p) => ({ ...p, cost_centavos: map.get(p.id) ?? null }));
  }

  /** Another product, archived ones too, with the same name and the same way of selling. Active ones come first. */
  async function findSameProduct(wanted, exceptId) {
    const rows = await fetchAll(() => db.from('products').select('id, name, sale_mode, pack_size, is_active').order('id'));
    const same = rows.filter((row) => row.id !== exceptId && sameProduct(row, wanted));
    return same.find((row) => row.is_active) ?? same[0] ?? null;
  }
  async function refuseSameProduct(wanted, exceptId) {
    const same = await findSameProduct(wanted, exceptId);
    if (same) throw new AppError(409, 'DUPLICATE_NAME', sameNameMessage(same));
  }

  r.get('/product-categories', requireAuth, async (req, res) => {
    const rows = unwrap(await db.from('product_categories').select('id, name').order('name'));
    res.json({ data: rows });
  });

  r.post('/product-categories', requireAuth, requireOwner,
    validate({ body: categoryBody }), async (req, res) => {
      const name = req.valid.body.name;
      const existing = unwrap(await db.from('product_categories').select('id')
        .ilike('name', name).maybeSingle());
      if (existing) throw new AppError(409, 'DUPLICATE_CATEGORY', 'A category with this name already exists.');
      const row = unwrap(await db.from('product_categories').insert({ name }).select('id, name').single());
      res.status(201).json({ data: row });
    });

  // Products keep the category by name, so the database changes both in one step.
  r.put('/product-categories/:id', requireAuth, requireOwner,
    validate({ params: idParam, body: categoryBody }), async (req, res) => {
      const row = unwrap(await db.rpc('rename_product_category', {
        p_actor: req.user.id, p_category_id: req.valid.params.id, p_name: req.valid.body.name,
      }));
      res.json({ data: row });
    });

  r.delete('/product-categories/:id', requireAuth, requireOwner,
    validate({ params: idParam }), async (req, res) => {
      const category = unwrap(await db.from('product_categories').select('id, name')
        .eq('id', req.valid.params.id).maybeSingle());
      if (!category) throw new AppError(404, 'NOT_FOUND', 'Category not found.');
      unwrap(await db.from('products').update({ category: null }).eq('category', category.name));
      unwrap(await db.from('product_categories').delete().eq('id', category.id));
      res.json({ data: { id: category.id, name: category.name } });
    });

  r.get('/products', requireAuth, validate({ query: productListQuery }), async (req, res) => {
    const { page, pageSize, search, status, category } = req.valid.query;
    const owner = req.user.role === 'owner';
    const effective = owner ? status : 'active';          // cashiers never see archived products
    const term = search ? cleanSearch(search) : '';
    const build = () => {
      let q = db.from('products').select(PRODUCT_COLS, { count: 'exact' });
      if (effective === 'active') q = q.eq('is_active', true);
      if (effective === 'archived') q = q.eq('is_active', false);
      if (category) q = q.eq('category', category);
      if (term) q = q.or(`name.ilike."*${term}*",barcode.ilike."*${term}*",category.ilike."*${term}*"`);
      return q.order('name').order('id');
    };
    const { data, total } = await paged(build, page, pageSize);
    res.json({ data: owner ? await withCosts(data) : data, page, pageSize, total });
  });

  r.get('/products/by-barcode', requireAuth, validate({ query: barcodeLookupQuery }), async (req, res) => {
    const row = unwrap(await db.from('products').select(PRODUCT_COLS)
      .eq('barcode', req.valid.query.barcode).eq('is_active', true).maybeSingle());
    if (!row) throw new AppError(404, 'NOT_FOUND', 'No active product has that barcode.');
    res.json({ data: req.user.role === 'owner' ? (await withCosts([row]))[0] : row });
  });

  // Lets the form say so while the name is being typed. data is null when the name is free.
  r.get('/products/by-name', requireAuth, requireOwner, validate({ query: nameLookupQuery }), async (req, res) => {
    const same = await findSameProduct(req.valid.query, req.valid.query.except);
    res.json({ data: same && { id: same.id, name: same.name, is_active: same.is_active, message: sameNameMessage(same) } });
  });

  r.get('/products/:id', requireAuth, validate({ params: idParam }), async (req, res) => {
    const owner = req.user.role === 'owner';
    let q = db.from('products').select(PRODUCT_COLS).eq('id', req.valid.params.id);
    if (!owner) q = q.eq('is_active', true);
    const row = unwrap(await q.maybeSingle());
    if (!row) throw new AppError(404, 'NOT_FOUND', 'Product not found.');
    res.json({ data: owner ? (await withCosts([row]))[0] : row });
  });

  r.post('/products', requireAuth, requireOwner, validate({ body: productCreate }), async (req, res) => {
    const b = req.valid.body;
    await refuseSameProduct(b);
    if (b.image_path) await checkPhoto(photos, b.image_path);
    const out = unwrap(await db.rpc('create_product', {
      p_actor: req.user.id, p_name: b.name, p_barcode: b.barcode ?? null, p_price_centavos: b.price_centavos,
      p_cost_centavos: b.cost_centavos, p_initial_stock: b.initial_stock, p_low_stock_threshold: b.low_stock_threshold,
    }));
    unwrap(await db.from('products').update({
      category: b.category,
      image_path: b.image_path ?? null,
      expiry_date: b.expiry_date ?? null,
      sale_mode: b.sale_mode,
      pack_size: b.pack_size ?? null,
      pack_price_centavos: b.pack_price_centavos ?? null,
    }).eq('id', out.id));
    const row = unwrap(await db.from('products').select(PRODUCT_COLS).eq('id', out.id).single());
    res.status(201).json({ data: (await withCosts([row]))[0] });
  });

  r.put('/products/:id', requireAuth, requireOwner, validate({ params: idParam, body: productUpdate }), async (req, res) => {
    const b = req.valid.body;
    const { id } = req.valid.params;
    // Products that already shared a name before this check can still be edited: only a change is checked.
    const before = unwrap(await db.from('products').select('name, sale_mode, pack_size, image_path').eq('id', id).maybeSingle());
    const after = { name: b.name, sale_mode: b.sale_mode ?? before?.sale_mode, pack_size: b.sale_mode ? b.pack_size : before?.pack_size };
    if (before && !sameProduct(before, after)) await refuseSameProduct(after, id);
    if (b.image_path && b.image_path !== before?.image_path) await checkPhoto(photos, b.image_path);
    unwrap(await db.rpc('update_product', {
      p_actor: req.user.id, p_product_id: id, p_name: b.name, p_barcode: b.barcode, p_price_centavos: b.price_centavos,
      p_cost_centavos: b.cost_centavos ?? null, p_low_stock_threshold: b.low_stock_threshold, p_is_active: null,
    }));
    if (Object.hasOwn(b, 'image_path')) {
      unwrap(await db.from('products').update({ image_path: b.image_path }).eq('id', id));
    }
    if (Object.hasOwn(b, 'expiry_date')) {
      unwrap(await db.from('products').update({ expiry_date: b.expiry_date }).eq('id', id));
    }
    if (Object.hasOwn(b, 'category')) {
      unwrap(await db.from('products').update({ category: b.category }).eq('id', id));
    }
    if (Object.hasOwn(b, 'sale_mode') || Object.hasOwn(b, 'pack_size') || Object.hasOwn(b, 'pack_price_centavos')) {
      unwrap(await db.from('products').update({
        sale_mode: b.sale_mode ?? 'individual',
        pack_size: b.pack_size ?? null,
        pack_price_centavos: b.pack_price_centavos ?? null,
      }).eq('id', id));
    }
    const row = unwrap(await db.from('products').select(PRODUCT_COLS).eq('id', id).single());
    res.json({ data: (await withCosts([row]))[0] });
  });

  for (const [path, active] of [['archive', false], ['restore', true]]) {
    r.post(`/products/:id/${path}`, requireAuth, requireOwner, validate({ params: idParam }), async (req, res) => {
      if (active) {
        const { id } = req.valid.params;
        const product = unwrap(await db.from('products').select('name, sale_mode, pack_size, is_active').eq('id', id).maybeSingle());
        const same = product && !product.is_active && await findSameProduct(product, id);
        if (same?.is_active) throw new AppError(409, 'DUPLICATE_NAME', sameNameMessage(same));
      }
      const out = unwrap(await db.rpc('set_product_active', {
        p_actor: req.user.id, p_product_id: req.valid.params.id, p_is_active: active }));
      res.json({ data: out });
    });
  }

  r.post('/products/:id/stock-adjustments', requireAuth, requireOwner,
    validate({ params: idParam, body: stockAdjustment }), async (req, res) => {
      const b = req.valid.body;
      const out = unwrap(b.total_cost_centavos === undefined
        ? await db.rpc('adjust_stock', {
          p_actor: req.user.id, p_product_id: req.valid.params.id, p_delta: b.delta, p_reason: b.reason, p_note: b.note ?? null })
        : await db.rpc('receive_delivery', {   // also sets the cost of one piece
          p_actor: req.user.id, p_product_id: req.valid.params.id, p_qty: b.delta, p_total_cost_centavos: b.total_cost_centavos, p_note: b.note ?? null }));
      if (Object.hasOwn(b, 'expiry_date')) {
        unwrap(await db.from('products').update({ expiry_date: b.expiry_date }).eq('id', req.valid.params.id));
      }
      res.status(201).json({ data: out });
    });

  r.get('/inventory/movements', requireAuth, requireOwner, validate({ query: movementsQuery }), async (req, res) => {
    const { page, pageSize, productId } = req.valid.query;
    const build = () => {
      let q = db.from('inventory_movements').select(
        'id, delta, qty_after, reason, note, total_cost_centavos, sale_id, created_at, product:products(id, name), user:profiles(full_name)',
        { count: 'exact' });
      if (productId) q = q.eq('product_id', productId);
      return q.order('created_at', { ascending: false }).order('id');
    };
    const { data, total } = await paged(build, page, pageSize);
    res.json({ data, page, pageSize, total });
  });

  r.get('/inventory/expiring', requireAuth, requireOwner, async (req, res) => {
    const today = manilaToday();
    const until = new Date(Date.parse(`${today}T00:00:00Z`) + EXPIRY_WARNING_DAYS * 86_400_000).toISOString().slice(0, 10);
    const rows = unwrap(await db.from('products').select('id, name, stock_qty, expiry_date')
      .eq('is_active', true).gt('stock_qty', 0).lte('expiry_date', until)
      .order('expiry_date').order('name').limit(200));
    res.json({ data: rows.map((p) => ({ ...p, expired: p.expiry_date < today })) });
  });

  r.get('/inventory/low-stock', requireAuth, requireOwner, async (req, res) => {
    const { data, error, count } = await db.from('low_stock_products').select('*', { count: 'exact' })
      .order('stock_qty').order('name').limit(200);
    unwrap({ error });
    res.json({ data, total: count ?? 0 });
  });

  // Low stock, with how many to buy based on what was sold lately.
  r.get('/inventory/shopping-list', requireAuth, requireOwner, async (req, res) => {
    const low = await fetchAll(() => db.from('low_stock_products').select('id').order('id'));
    const ids = low.map((row) => row.id);
    const products = await fetchByIds(ids, (some) => db.from('products')
      .select('id, name, category, pack_size, stock_qty, low_stock_threshold, created_at').in('id', some).order('id'));
    const costs = new Map((await fetchByIds(ids, (some) => db.from('product_costs')
      .select('product_id, cost_centavos').in('product_id', some).order('product_id'))).map((row) => [row.product_id, row.cost_centavos]));
    const now = Date.now();
    const since = new Date(now - SALES_DAYS * 86_400_000).toISOString();
    // A void that went back on the shelf cancels its sale here.
    const moves = await fetchByIds(ids, (some) => db.from('inventory_movements').select('product_id, delta')
      .in('product_id', some).in('reason', ['sale', 'void']).gte('created_at', since).order('id'));
    const sold = new Map();
    for (const move of moves) sold.set(move.product_id, (sold.get(move.product_id) ?? 0) - Number(move.delta));
    const data = products.map((product) => {
      const sold_qty = Math.max(0, sold.get(product.id) ?? 0);
      const daysOnSale = Math.min(SALES_DAYS, (now - Date.parse(product.created_at)) / 86_400_000);
      return {
        id: product.id, name: product.name, category: product.category, pack_size: product.pack_size, stock_qty: product.stock_qty,
        cost_centavos: costs.get(product.id) || null, sold_qty, suggested_qty: suggestOrder(product, sold_qty, daysOnSale),
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
    res.json({ data });
  });

  return r;
}
