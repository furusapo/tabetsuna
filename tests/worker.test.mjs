import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { digest, randomToken } from '../src/security.mjs';
import { sendProductMail } from '../src/product-mail.mjs';

const appUrl = 'https://tabetsuna.test';
const today = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
const firstSlot = '10:00〜12:00';
const tempPassword = 'Test-only-first-password';
const newPassword = 'Test-only-changed-password';
const workerModules = ['worker', 'security', 'demo', 'activity-reports', 'product-mail'].map(name => ({ type: 'ESModule', path: 'src/' + name + '.mjs' }));

async function migrate(db, files = ['0001_initial.sql', '0002_food_access_and_reports.sql', '0003_pickup_through_use_date.sql']) {
  for (const file of files) {
    const schema = await readFile('migrations/' + file, 'utf8');
    await db.batch(schema.trim().split(/;\n+(?=(?:CREATE|ALTER|UPDATE|INSERT|DROP) )/).map(sql => db.prepare(sql)));
  }
}

test('Worker and D1 share bookings between accounts and enforce roles and stock', async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: workerModules,
    compatibilityDate: '2026-10-30',
    compatibilityFlags: ['nodejs_compat'], d1Databases: { DB: 'tabetsuna-tests' }
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  await migrate(db);
  const setupToken = randomToken();
  await db.prepare('INSERT INTO setup_codes VALUES (?, ?)').bind(await digest(setupToken), Math.floor(Date.now() / 1000) + 600).run();

  const request = (path, { method = 'GET', body, cookie, origin = appUrl } = {}) =>
    mf.dispatchFetch(appUrl + '/api/' + path, {
      method,
      headers: { ...(method !== 'GET' && { Origin:origin, 'Content-Type':'application/json' }), ...(cookie && { Cookie:cookie }) },
      ...(body !== undefined && {body:JSON.stringify(body)})
    });
  const send = (path, body, cookie, method = 'POST') => request(path,{method,body,cookie});
  const sessionCookie = response => {
    assert.equal(response.status, 200);
    assert.match(response.headers.get('Set-Cookie'), /Secure; HttpOnly; SameSite=Strict/);
    return response.headers.get('Set-Cookie').split(';')[0];
  };
  const state = async cookie => {
    const response = await request('state',{cookie});
    assert.equal(response.status,200);
    return response.json();
  };
  async function issueAndActivate(account, admin) {
    const creation = await send('accounts',{...account,password:tempPassword},admin);
    assert.equal(creation.status,204,await creation.text());
    const login = await send('login',{login:account.login,password:tempPassword});
    const cookie = sessionCookie(login);
    assert.equal((await login.json()).session.mustChange,true);
    assert.equal((await state(cookie)).bookings.length,0);
    const changed = await send('password',{current:tempPassword,password:newPassword},cookie,'PUT');
    assert.equal(changed.status,204,await changed.text());
    return cookie;
  }

  assert.deepEqual(await state(),{session:null});
  assert.equal((await send('login',{login:'staff',password:'demo2026'})).status,401);
  assert.equal((await request('setup',{method:'POST',origin:'https://other.test',body:{}})).status,403);
  const boot = {token:setupToken,login:'test-admin',password:'Test-only-admin-password'};
  const init = await send('setup',boot);
  const admin = sessionCookie(init);
  assert.equal((await init.json()).session.manager,true);
  assert.equal((await send('demo/reset',{},admin)).status,404);
  assert.equal((await send('setup',boot)).status,403);
  assert.equal((await send('login',{login:'test-admin',password:'wrong'})).status,401);
  const member = await issueAndActivate({role:'member',login:'test-member',name:'検証用子ども食堂'},admin);
  const other = await issueAndActivate({role:'member',login:'test-other',name:'検証用別団体'},admin);
  const staff = await issueAndActivate({role:'staff',site:'suga',login:'test-staff'},admin);
  assert.equal((await send('accounts',{login:'test-forbidden'},staff)).status,403);
  const profile = {prefecture:'栃木県',city:'佐野市',address:'架空町1-2-3',contactName:'検証担当',postalCode:'3270843'};
  assert.equal((await send('profile',profile,member,'PUT')).status,204);
  assert.equal((await send('profile',{...profile,prefecture:'埼玉県',city:'川口市'},other,'PUT')).status,204);
  assert.equal((await send('products',{site:'sano'},staff)).status,403);
  for (const [site,name,stock] of [['sano','食パン',5],['sano','豆腐',1],['suga','米',9]]) {
    const response = await send('products',{site,name,stock,kind:'賞味期限',unit:'袋',expires:today},admin);
    assert.equal(response.status,204,await response.text());
  }
  const memberState = await state(member);
  const bread = memberState.products.find(product => product.name === '食パン').id;
  const tofu = memberState.products.find(product => product.name === '豆腐').id;
  assert.equal(memberState.products.length,3);
  assert.equal((await state(staff)).products.length,1);
  assert.equal(Object.values((await state(staff)).profiles).some(org => org.prefecture === '栃木県'),false);

  const order = (items, requestId = crypto.randomUUID()) => ({requestId,use:today,slot:firstSlot,items});
  const failed = await send('bookings',order([{product:bread,count:2},{product:tofu,count:2}]),member);
  assert.equal(failed.status,409,await failed.text());
  assert.equal((await state(member)).products.find(product => product.id === bread).stock,5);
  const purchase = order([{product:bread,count:2},{product:tofu,count:1}]);
  assert.equal((await send('bookings',purchase,member)).status,204);
  assert.equal((await send('bookings',purchase,member)).status,204);
  const [first,second] = await Promise.all([
    send('bookings',order([{product:bread,count:2}]),member),
    send('bookings',order([{product:bread,count:2}]),member)
  ]);
  assert.deepEqual([first.status,second.status].sort(),[204,409]);
  const adminState = await state(admin);
  assert.equal(adminState.products.find(product => product.id === bread).stock,1);
  assert.equal(adminState.bookings.length,3);
  assert.equal((await state(other)).bookings.length,0);
  assert.equal((await state(staff)).bookings.length,0);
  const breadOrder = adminState.bookings.find(item => item.product === bread);
  assert.equal((await send('bookings/'+breadOrder.id+'/cancel',{},other)).status,409);
  assert.equal((await send('bookings/'+breadOrder.id+'/cancel',{},member)).status,204);
  assert.equal((await send('bookings/'+breadOrder.id+'/cancel',{},member)).status,409);
  assert.equal((await state(admin)).products.find(product => product.id === bread).stock,3);
  const group = {site:'sano',organization:memberState.session.organization,pickup:today,slot:firstSlot};
  assert.equal((await send('handoff',group,admin)).status,409);
  const pending = (await state(admin)).bookings.filter(item => item.status === 'pending');
  assert.equal((await send('preparation',{...group,checked:true,ids:pending.map(item=>item.id)},staff)).status,403);
  assert.equal((await send('preparation',{...group,checked:true,ids:pending.map(item=>item.id)},admin)).status,204);
  assert.equal((await send('handoff',group,admin)).status,204);
  assert.equal((await state(member)).bookings.filter(item => item.status === 'done').length,2);
  assert.equal((await send('logout',{},member)).status,200);
  assert.deepEqual(await state(member),{session:null});
});

test('Staff can reset demo bookings, inventory and profiles while keeping demo sessions', async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: workerModules, compatibilityDate: '2026-10-30',
    compatibilityFlags: ['nodejs_compat'], d1Databases: { DEMO_DB: 'tabetsuna-demo-test' }
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DEMO_DB');
  await migrate(db);
  const demoSeed = await readFile('demo/initialize.sql', 'utf8');
  await db.batch(demoSeed.trim().split(/;\s+/).map(sql => db.prepare(sql)));

  function request(path, options = {}) {
    const { method = 'GET', body, cookie } = options;
    return mf.dispatchFetch(appUrl + '/api/' + path, {
      method,
      headers: { Origin: appUrl, 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  }
  const state = async cookie => {
    const res = await request('state', { cookie });
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  };
  const [first, second] = await Promise.all([state(), state()]);
  assert.deepEqual(first, second);
  const { accounts, password } = first.demo;
  assert.deepEqual(accounts.map(([, id]) => id), ['hidamari', 'aozora', 'staff']);
  const [hidamari, aozora, staff] = await Promise.all(accounts.map(async ([, login]) => {
    const res = await request('login', { method: 'POST', body: { login, password } });
    assert.equal(res.status, 200, await res.clone().text());
    const { products } = await res.json();
    assert.ok(products.length > 0);
    for (const { photo } of products) {
      assert.match(photo, /^\/demo-foods\/[a-z]+\.webp$/);
      const image = await readFile('public' + photo);
      assert.equal(image.toString('ascii',8,12), 'WEBP');
    }
    return res.headers.get('Set-Cookie').split(';')[0];
  }));
  assert.deepEqual((await state(hidamari)).session.sites, ['suga', 'sano']);
  const member = await state(aozora);
  assert.deepEqual(member.session.sites, ['suga', 'sano']);
  assert.equal(member.session.mustChange, false);
  assert.equal((await state(staff)).products.length, 6);
  const food = member.products.find(item => item.site === 'sano');
  const booked = await request('bookings', { method: 'POST', cookie: aozora, body: {
    use: today, slot: firstSlot, requestId: crypto.randomUUID(),
    items: [{ product: food.id, count: 1 }]
  } });
  assert.equal(booked.status, 204, await booked.text());
  const staffData = await state(staff);
  assert.equal(staffData.bookings.length, 1);
  assert.equal(staffData.products.find(item => item.id === food.id).stock, food.stock - 1);
  assert.equal((await state(hidamari)).bookings.length, 0);

  const reset = cookie => request('demo/reset', { method: 'POST', cookie, body: {} });
  assert.equal((await reset()).status, 401);
  assert.equal((await reset(aozora)).status, 403);
  const sampleProfile = member.profiles[member.session.organization];
  const updated = await request('profile', { method: 'PUT', cookie: aozora,
    body: { ...sampleProfile, contactName: '変更した担当者' } });
  assert.equal(updated.status, 204);
  const added = await request('products', { method: 'POST', cookie: staff, body: {
    site: 'suga', name: '検証用のお米', kind: '賞味期限', expires: today, stock: 3, unit: '袋'
  } });
  assert.equal(added.status, 204);
  assert.equal((await state(staff)).products.length, 7);

  const resetResult = await reset(staff);
  assert.equal(resetResult.status, 204, await resetResult.text());
  const resetMember = await state(aozora);
  const resetStaff = await state(staff);
  assert.equal(resetMember.session.login, 'aozora');
  assert.deepEqual(resetMember.profiles[member.session.organization], sampleProfile);
  assert.equal(resetMember.products.find(item => item.name === food.name).stock, food.stock);
  assert.equal(resetStaff.products.length, 6);
  assert.equal(resetStaff.bookings.length, 0);
  assert.equal(await db.prepare('SELECT COUNT(*) FROM product_notifications').first('COUNT(*)'), 0);

  for (const [path, method] of [['password','PUT'], ['accounts','POST'], ['setup','POST']]) {
    assert.equal((await request(path, { method, cookie: staff, body: {} })).status, 403);
  }
  await db.prepare("UPDATE demo_calendar SET refreshed_on = '2000-01-01'").run();
  const [nextMember, nextStaff] = await Promise.all([state(aozora), state(staff)]);
  assert.notEqual(nextMember.products.find(item => item.name === food.name).id, resetMember.products.find(item => item.name === food.name).id);
  assert.equal(nextMember.products.find(item => item.name === food.name).stock, food.stock);
  assert.equal(nextStaff.products.length, 6);
  assert.equal(nextStaff.products.filter(item => item.photo.startsWith('/demo-foods/')).length, 6);
  assert.equal(nextStaff.bookings.length, 0);
});

test('Browser entry point uses the Worker API and contains no demo account or local database', async () => {
  const html = await readFile('public/index.html','utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new vm.Script(script));
  assert.match(script, /fetch\('\/api\//);
  assert.doesNotMatch(script, /localStorage|demo2026|staffLogin/);
});

test('No.002 preserves history, applies cross-site tofu quotas, and gates food on delivered activity reports', async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: workerModules, compatibilityDate: '2026-10-30',
    compatibilityFlags: ['nodejs_compat'], d1Databases: { DB: 'tabetsuna-no002' }
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const date = offset => new Date(Date.parse(today) + offset * 86400000).toISOString().slice(0,10);
  const token = randomToken();
  const org = crypto.randomUUID();
  const legacyProduct = crypto.randomUUID();
  const legacyBatch = crypto.randomUUID();
  const legacyBooking = crypto.randomUUID();
  await migrate(db,['0001_initial.sql']);
  await db.batch([
    db.prepare('INSERT INTO organizations (id,name,prefecture) VALUES (?, ?, ?)').bind(org,'移行検証団体','埼玉県'),
    db.prepare('INSERT INTO products VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(legacyProduct,'suga','木綿豆腐','賞味期限',date(14),18,'丁',''),
    db.prepare('INSERT INTO booking_batches VALUES (?, ?, ?)').bind(legacyBatch,org,'legacy'),
    db.prepare(`INSERT INTO bookings(id,batch_id,organization_id,product_id,site,quantity,use_date,pickup_date,slot,
      created_at,status,prepared,handed_over_at) VALUES (?,?,?,?,?,?,?,?,?,?,'done',1,?)`)
      .bind(legacyBooking,legacyBatch,org,legacyProduct,'suga',2,date(-10),date(-10),firstSlot,1,new Date().toISOString()),
    db.prepare('INSERT INTO setup_codes VALUES (?, ?)').bind(await digest(token),Math.floor(Date.now()/1000)+600)
  ]);
  await migrate(db,['0002_food_access_and_reports.sql','0003_pickup_through_use_date.sql']);
  assert.equal(await db.prepare('SELECT stock FROM products WHERE id = ?').bind(legacyProduct).first('stock'),16);
  assert.equal(await db.prepare('SELECT report_required FROM bookings WHERE id = ?').bind(legacyBooking).first('report_required'),0);
  assert.equal(await db.prepare('SELECT category FROM product_details WHERE product_id = ?').bind(legacyProduct).first('category'),'tofu');

  const request = (path, body, cookie, method = body === undefined ? 'GET' : 'POST') =>
    mf.dispatchFetch(appUrl + '/api/' + path, {
      method, headers:{Origin:appUrl,'Content-Type':'application/json',...(cookie && {Cookie:cookie})},
      body:body === undefined ? undefined : JSON.stringify(body)
    });
  const auth = response => response.headers.get('set-cookie')?.split(';')[0];
  const login = async (username,password) => {
    const res = await request('login',{login:username,password});
    assert.equal(res.status,200,await res.clone().text());
    return auth(res);
  };
  const init = await request('setup',{token,login:'no002-owner',password:newPassword});
  assert.equal(init.status,200,await init.clone().text());
  const owner = auth(init);
  async function issue(fields) {
    const res = await request('accounts',{...fields,password:tempPassword},owner);
    assert.equal(res.status,204,await res.text());
    const cookie = await login(fields.login,tempPassword);
    assert.equal((await request('password',{current:tempPassword,password:newPassword},cookie,'PUT')).status,204);
    return cookie;
  }
  const account = {
    role:'member', login:'no002-dining', name:'検証こども食堂', representativeName:'検証担当',
    phone:'048-000-0000', email:'registered@example.test', activityType:'こども食堂',
    usualAttendees:21, approved:true, prefecture:'大阪府', city:'大阪市', address:'架空1番地', postalCode:''
  };
  const member = await issue(account);
  const unconfigured = await issue({role:'member',login:'no002-unconfigured',name:'人数未設定'});
  const suga = await issue({role:'staff',login:'no002-suga',site:'suga'});
  const sano = await issue({role:'staff',login:'no002-sano',site:'sano'});
  const state = async cookie => {
    const res = await request('state',undefined,cookie);
    assert.equal(res.status,200,await res.clone().text());
    return res.json();
  };
  const organization = (await state(member)).session.organization;
  const makerProduct = async (cookie, site, name, category, custom = {}) => {
    const res = await request('products',{
      site,name,category,kind:'賞味期限',expires:date(14),stock:40,unit:category === 'tofu' ? '丁' : '袋',
      photo:'data:image/jpeg;base64,/9j/2Q==',...custom
    },cookie);
    assert.equal(res.status,204,await res.text());
    return (await state(cookie)).products.find(product => product.name === name);
  };
  assert.equal((await request('organizations/'+organization,{usualAttendees:200},member,'PUT')).status,403);
  assert.equal((await request('organizations/'+organization,{usualAttendees:23},owner,'PUT')).status,204);
  assert.equal((await state(member)).tofu.defaultLimit,11);
  assert.equal((await request('organizations/'+organization,{usualAttendees:21},owner,'PUT')).status,204);

  const a = await makerProduct(suga,'suga','木綿豆腐の別入荷','tofu');
  const b = await makerProduct(sano,'sano','絹ごし豆腐','tofu');
  const nonTofu = await makerProduct(sano,'sano','お米','other',{
    pickupFrom:date(1),pickupUntil:date(3),pickupSlot:firstSlot
  });
  assert.deepEqual((await state(member)).session.sites,['suga','sano']);
  assert.ok((await state(member)).products.some(product => product.id === b.id));
  assert.ok((await state(suga)).products.every(product => product.site === 'suga'));
  assert.equal((await request('products',{site:'sano'},suga)).status,403);

  const order = (items,use=today) => ({requestId:crypto.randomUUID(),use,slot:firstSlot,items});
  assert.equal((await request('bookings',order([{product:a.id,count:1}]),unconfigured)).status,409);
  const combined = order([{product:a.id,count:3},{product:b.id,count:2}]);
  assert.equal((await request('bookings',combined,member)).status,204);
  assert.equal((await request('bookings',combined,member)).status,204);
  const parallel = await Promise.all([a,b].map(product => request('bookings',order([{product:product.id,count:4}]),member)));
  assert.deepEqual(parallel.map(response => response.status).sort(),[204,409]);
  const booked = await state(member);
  assert.equal(booked.tofu.totals[today],9);
  const cancelled = booked.bookings.find(row => row.product === a.id && row.count === 3);
  assert.equal((await request('bookings/'+cancelled.id+'/cancel',{},member)).status,204);
  assert.equal((await state(member)).tofu.totals[today],6);
  assert.equal((await request('tofu-limit',{organization,use:today,quantity:18},suga,'PUT')).status,403);
  assert.equal((await request('tofu-limit',{organization,use:today,quantity:18},owner,'PUT')).status,204);
  assert.equal((await request('bookings',order([{product:a.id,count:12}]),member)).status,204);
  assert.equal((await state(member)).tofu.totals[today],18);
  assert.equal((await request('bookings',order([{product:b.id,count:1,pickup:date(1)}],date(2)),member)).status,204);
  assert.equal((await request('bookings',order([{product:b.id,count:1,pickup:date(3)}],date(2)),member)).status,400);
  assert.equal((await request('bookings',order([{product:b.id,count:1,pickup:date(-1)}],date(2)),member)).status,400);
  assert.equal((await request('bookings',order([{product:nonTofu.id,count:1,pickup:today}],date(2)),member)).status,409);
  assert.equal((await request('bookings',order([{product:nonTofu.id,count:18,pickup:date(1)}],date(2)),member)).status,204);
  assert.ok((await state(member)).bookings.some(row => row.product === b.id && row.use === date(2) && row.pickup === date(1)));
  assert.equal((await request('bookings',order([{product:nonTofu.id,count:1}],date(4)),member)).status,409);

  const active = (await state(member)).bookings.filter(row => row.use === today && row.status === 'pending');
  for (const [site,cookie] of [['suga',suga],['sano',sano]]) {
    const group = {site,organization,pickup:today,slot:firstSlot};
    assert.equal((await request('preparation',{...group,ids:active.filter(b => b.site === site).map(b => b.id),checked:true},cookie)).status,204);
    assert.equal((await request('handoff',group,cookie)).status,204);
  }
  const delivered = await state(member);
  assert.equal(delivered.tofu.totals[today],18);
  assert.equal(delivered.restricted,false);
  assert.equal((await request('bookings/'+active[0].id+'/cancel',{},member)).status,409);
  assert.equal(delivered.reports.filter(r => r.status === 'waiting').length,1);

  await db.prepare("UPDATE bookings SET use_date = ? WHERE organization_id = ? AND status = 'done'").bind(date(-1),organization).run();
  const overdue = active.find(row => row.site === 'suga' && row.count === 12);
  await db.prepare('UPDATE bookings SET use_date = ? WHERE id = ?').bind(date(-8),overdue.id).run();
  const restricted = await state(member);
  assert.equal(restricted.restricted,true);
  assert.deepEqual(restricted.products,[]);
  assert.ok(restricted.bookings.some(row => row.use === date(2)));
  assert.equal(restricted.reports.find(row => row.use === date(-8)).status,'overdue');
  assert.equal(restricted.reports.find(row => row.use === date(-1)).status,'waiting');
  assert.equal((await request('products/'+a.id+'/photo',undefined,member)).status,403);
  assert.equal((await request('bookings',order([{product:a.id,count:1}],date(1)),member)).status,403);

  const photo = 'data:image/jpeg;base64,/9j/2Q==';
  assert.equal((await request('reports',{use:date(-1),attendees:17,message:'おいしく利用しました',photo},member)).status,204);
  assert.equal((await request('reports',{use:date(-1),attendees:17,message:'二重送信'},member)).status,409);
  assert.equal((await state(member)).restricted,true);
  assert.equal((await request('reports',{organization,use:date(-8),attendees:19,message:'紙の報告'},owner)).status,204);
  const released = await state(member);
  assert.equal(released.restricted,false);
  assert.equal(released.reports.find(row => row.use === date(-8)).report.onBehalf,true);
  const makerReports = (await state(sano)).reports;
  assert.equal(makerReports.length,1);
  assert.ok(makerReports[0].items.every(food => food.name === b.name));
  assert.equal((await request(makerReports[0].report.photo.replace('/api/',''),undefined,sano)).status,200);
  assert.equal((await request(makerReports[0].report.photo.replace('/api/',''),undefined,unconfigured)).status,404);
  assert.ok((await state(owner)).reports.some(item => item.status === 'upcoming'));
  assert.equal((await request('reports',{use:date(-10),attendees:2,message:'過去分'},member)).status,409);

  const sent = [];
  const mailEnv = {DB:db,PRODUCT_MAIL_FROM:'notifications@example.test',PRODUCT_MAIL:{
    async send(message) {
      assert.equal(message.to,'registered@example.test');
      assert.equal(message.subject,'【たべつな】新しい食材が登録されました');
      if (message.text.includes('お米')) throw new Error('provider rejected');
      sent.push(message);
    }
  }};
  await Promise.all([sendProductMail(mailEnv),sendProductMail(mailEnv)]);
  await sendProductMail(mailEnv);
  assert.equal(sent.length,2);
  assert.ok(sent.some(message => message.text.includes('提供数量：40丁')));
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM product_notifications WHERE status = 'failed'").first('n'),1);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM product_notifications WHERE status = 'sent'").first('n'),2);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM product_notifications WHERE product_id = ?').bind(legacyProduct).first('n'),0);
});
