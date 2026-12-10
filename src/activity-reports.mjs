const delivered = "b.status = 'done' AND b.report_required = 1";
const manufacturer = 'd.manufacturer_id = ?';
const manager = account => account.role === 'staff' && account.staff_site === 'all';
const maker = account => account.manufacturer_id || account.staff_site;

export async function reportCalendar(db, account, day) {
  let scope;
  let args;
  if (account.role === 'member') {
    scope = 'b.organization_id = ? AND ' + delivered;
    args = [account.organization_id];
  } else if (manager(account)) {
    scope = `(${delivered} OR (b.status = 'pending' AND b.use_date > ?))`;
    args = [day];
  } else {
    scope = `${manufacturer} AND ${delivered} AND r.id IS NOT NULL`;
    args = [maker(account)];
  }
  const { results } = await db.prepare(`SELECT b.organization_id, o.name AS organization_name,
    b.use_date, b.status, b.quantity, p.name, p.unit,
    r.id AS report_id, r.attendees, r.message, r.submitted_at,
    (r.photo <> '') AS has_photo, r.on_behalf,
    date(b.use_date, '+7 days') AS due
    FROM bookings b JOIN organizations o ON o.id = b.organization_id
    JOIN products p ON p.id = b.product_id JOIN product_details d ON d.product_id = p.id
    LEFT JOIN activity_reports r ON r.organization_id = b.organization_id AND r.use_date = b.use_date
    WHERE ${scope}
    ORDER BY b.use_date DESC, o.name, p.name`).bind(...args).all();

  const activities = new Map();
  for (const row of results) {
    const key = row.organization_id + ':' + row.use_date;
    if (!activities.has(key)) {
      activities.set(key, {
        organization: row.organization_id, organizationName: row.organization_name,
        use: row.use_date, due: row.due,
        status: row.report_id ? 'submitted' : row.use_date > day ? 'upcoming' : row.due < day ? 'overdue' : 'waiting',
        items: [],
        report: row.report_id ? {
          id: row.report_id, attendees: row.attendees, message: row.message,
          submittedAt: row.submitted_at, onBehalf: Boolean(row.on_behalf),
          photo: row.has_photo ? '/api/reports/' + row.report_id + '/photo' : ''
        } : null
      });
    }
    const entry = activities.get(key);
    if (row.status === 'done' || entry.status === 'upcoming') {
      entry.items.push({ name: row.name, count: row.quantity, unit: row.unit });
    }
  }
  return [...activities.values()];
}

export function blockedActivity(db, organization, day) {
  return db.prepare(`SELECT b.use_date FROM bookings b
    WHERE b.organization_id = ? AND b.use_date < ? AND ${delivered}
      AND NOT EXISTS (SELECT 1 FROM activity_reports r
        WHERE r.organization_id = b.organization_id AND r.use_date = b.use_date)
    ORDER BY b.use_date LIMIT 1`).bind(organization, day).first();
}

export function storeActivityReport(db, organization, body, account) {
  return db.prepare(`INSERT INTO activity_reports
    (id, organization_id, use_date, attendees, message, photo, submitted_by, submitted_at, on_behalf)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM bookings b WHERE b.organization_id = ? AND b.use_date = ? AND ${delivered})
    ON CONFLICT(organization_id, use_date) DO NOTHING RETURNING id`)
    .bind(crypto.randomUUID(), organization, body.use, body.attendees, body.message.trim(), body.photo || '',
      account.login, new Date().toISOString(), Number(account.role === 'staff'), organization, body.use).first();
}

export function activityPhoto(db, id, account) {
  if (manager(account)) {
    return db.prepare("SELECT photo FROM activity_reports WHERE id = ? AND photo <> ''").bind(id).first();
  }
  if (account.role === 'member') {
    return db.prepare("SELECT photo FROM activity_reports WHERE id = ? AND organization_id = ? AND photo <> ''")
      .bind(id, account.organization_id).first();
  }
  return db.prepare(`SELECT r.photo FROM activity_reports r WHERE r.id = ? AND r.photo <> ''
    AND EXISTS (SELECT 1 FROM bookings b JOIN products p ON p.id = b.product_id JOIN product_details d ON d.product_id = p.id
      WHERE b.organization_id = r.organization_id AND b.use_date = r.use_date
        AND ${delivered} AND ${manufacturer})`).bind(id, maker(account)).first();
}
