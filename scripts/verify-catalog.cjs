const assert = require('node:assert/strict');

// The checkout harness supplies a disposable database, a loopback client and an admin.
module.exports = async function verifyCatalog(db, request, admin) {
  const fixtures = [
    // Colour, size, physical, held, active. Missing inventory is distinct from a missing size.
    [['Bone', 'M', 2, 2], ['Bone', 'S', 2, 0], ['Black', 'M', 4, 0]],
    [['Bone', 'M', 0, 0], ['Black', 'S', 0, 0]],
    [['Bone', 'M', 2, 1], ['Black', 'S', 5, 5]],
    [['Bone', 'M', null, 0], ['Black', 'M', 5, 0, false]],
    [['Bone', 'S', 1, 0], ['Black', 'M', 1, 1]],
  ];
  const slugs = fixtures.map((_, i) => 'qa-matrix-' + i);
  for (const [i, rows] of fixtures.entries()) {
    await db.product.create({ data: {
      id: slugs[i], slug: slugs[i], name: 'QA matrix', description: 'Isolated stock cases',
      status: 'ACTIVE', basePrice: 10, position: 10, createdAt: new Date('2025-01-01Z'),
      variants: { create: rows.map(([colorName, size, quantity, reservedQuantity, active = true], j) => ({
        colorName, size, active, sku: slugs[i] + '-' + j, price: 10,
        ...(quantity === null ? {} : {inventory: { create: { quantity, reservedQuantity } }}),
      })) },
    }});
  }
  let comparisons = 0;
  for (const color of ['', 'bone', 'black']) {
    for (const size of ['', 's', 'm', 'xl']) {
      for (const stock of [undefined, true, false]) {
        const params = new URLSearchParams({ q: 'qa-matrix' });
        if (color) params.set('color', color);
        if (size) params.set('size', size);
        if (stock !== undefined) params.set('inStock', String(stock));
        const expected = slugs.filter((_, i) => {
          const matches = fixtures[i].filter(([c,s,,,active = true]) =>
            active && (!color || c.toLowerCase() === color) && (!size || s.toLowerCase() === size));
          const sellable = matches.some(([, , qty, held]) => qty !== null && qty > held);
          return matches.length && (stock === undefined || stock === sellable);
        });
        for (const prefix of ['', 'admin/']) {
          const response = await request(prefix + 'catalog/products?' + params, undefined, prefix ? admin : {});
          assert.equal(response.status, 200);
          assert.equal(response.body.total, expected.length);
          assert.deepEqual(response.body.items.map(p => p.slug), expected, prefix + params);
          comparisons++;
        }
      }
    }
  }
  for (const sort of ['featured', 'price-asc', 'price-desc', 'name-asc', 'newest']) {
    const actual = [];
    for (let page=1; page<=3; page++) {
      const r = await request('catalog/products?q=qa-matrix&inStock=true&limit=2&sort='+sort+'&page='+page);
      assert.equal(r.status, 200);
      assert.deepEqual([r.body.total,r.body.pages], [3,2]);
      if (page===3) assert.equal(r.body.items.length,0);
      actual.push(...r.body.items.map(p => p.slug));
    }
    assert.deepEqual(actual, [slugs[0], slugs[2], slugs[4]]);
  }
  for (const value of ['maybe', '0', '', 'true&inStock=false']) {
    assert.equal((await request('catalog/products?inStock='+value)).status, 400);
  }
  const batch = await request('catalog/availability?slugs=' + slugs.join(','));
  assert.equal(batch.status,200);
  assert.equal(batch.body.length,5);
  assert.deepEqual(batch.body.find(p=>p.slug===slugs[3]).variants,[{color:'Bone',size:'M',inStock:false}]);
  assert.equal((await request('catalog/availability?slugs=a,a')).status,400);
  assert.equal((await request('catalog/availability?slugs='+Array.from({length:51},(_,i)=>'p'+i).join(','))).status,400);
  console.log('PASS',comparisons,'public and admin stock comparisons, 5 tie-break sorts, invalid filters and batch limits');
};
