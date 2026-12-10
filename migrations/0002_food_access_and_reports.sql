ALTER TABLE organizations ADD COLUMN representative_name TEXT NOT NULL DEFAULT '';
ALTER TABLE organizations ADD COLUMN phone TEXT NOT NULL DEFAULT '';
ALTER TABLE organizations ADD COLUMN email TEXT NOT NULL DEFAULT '';
ALTER TABLE organizations ADD COLUMN activity_type TEXT NOT NULL DEFAULT '';
ALTER TABLE organizations ADD COLUMN usual_attendees INTEGER CHECK (usual_attendees >= 0);
ALTER TABLE organizations ADD COLUMN approved INTEGER NOT NULL DEFAULT 0 CHECK (approved IN (0, 1));

CREATE TABLE manufacturers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL
);

INSERT INTO manufacturers VALUES ('suga', '須賀食品'), ('sano', '豆心フーズ');

CREATE TABLE pickup_sites (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  manufacturer_id TEXT NOT NULL REFERENCES manufacturers(id)
);

INSERT INTO pickup_sites VALUES ('suga', '須賀食品', 'suga'), ('sano', '豆心フーズ（佐野）', 'sano');

ALTER TABLE accounts ADD COLUMN manufacturer_id TEXT REFERENCES manufacturers(id);
UPDATE accounts SET manufacturer_id = staff_site WHERE staff_site IN ('suga', 'sano');

CREATE TABLE product_details (
  product_id TEXT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  manufacturer_id TEXT NOT NULL REFERENCES manufacturers(id),
  category TEXT NOT NULL DEFAULT 'other' CHECK (category IN ('other', 'tofu')),
  pickup_from TEXT,
  pickup_until TEXT,
  pickup_slot TEXT,
  offered_quantity INTEGER NOT NULL CHECK (offered_quantity >= 0)
);

INSERT INTO product_details(product_id, manufacturer_id, category, offered_quantity)
SELECT id, site,
  CASE WHEN unit = '丁' AND (name = '豆腐' OR name LIKE '木綿豆腐%' OR name LIKE '絹ごし豆腐%' OR name LIKE '絹豆腐%' OR name LIKE '充填豆腐%')
    THEN 'tofu' ELSE 'other' END,
  stock
FROM products;

CREATE TRIGGER initialize_product_details
AFTER INSERT ON products
BEGIN
  INSERT INTO product_details(product_id, manufacturer_id, category, offered_quantity)
  SELECT NEW.id, s.manufacturer_id,
    CASE WHEN NEW.unit = '丁' AND (NEW.name = '豆腐' OR NEW.name LIKE '木綿豆腐%' OR NEW.name LIKE '絹ごし豆腐%' OR NEW.name LIKE '絹豆腐%' OR NEW.name LIKE '充填豆腐%')
      THEN 'tofu' ELSE 'other' END,
    NEW.stock
  FROM pickup_sites s WHERE s.id = NEW.site;
END;

ALTER TABLE bookings ADD COLUMN report_required INTEGER NOT NULL DEFAULT 0 CHECK (report_required IN (0, 1));

CREATE TABLE tofu_limit_overrides (
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  use_date TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity >= 0),
  PRIMARY KEY (organization_id, use_date)
);

CREATE TABLE activity_reports (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  use_date TEXT NOT NULL,
  attendees INTEGER NOT NULL CHECK (attendees >= 0),
  message TEXT NOT NULL CHECK (length(trim(message)) > 0),
  photo TEXT NOT NULL DEFAULT '',
  submitted_by TEXT NOT NULL,
  submitted_at TEXT NOT NULL,
  on_behalf INTEGER NOT NULL DEFAULT 0 CHECK (on_behalf IN (0, 1)),
  UNIQUE (organization_id, use_date)
);

CREATE INDEX bookings_org_activity ON bookings(organization_id, use_date, status);
CREATE INDEX bookings_reportable ON bookings(use_date, organization_id) WHERE status = 'done' AND report_required = 1;
CREATE INDEX products_manufacturer ON product_details(manufacturer_id, product_id);

CREATE TABLE product_notifications (
  product_id TEXT NOT NULL REFERENCES products(id),
  recipient TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'uncertain')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt INTEGER,
  sent_at INTEGER,
  error TEXT,
  PRIMARY KEY (product_id, recipient)
);

CREATE INDEX product_notifications_queue ON product_notifications(status, last_attempt);

DROP TRIGGER reserve_stock;

CREATE TRIGGER reserve_stock
BEFORE INSERT ON bookings
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM bookings b
    WHERE b.organization_id = NEW.organization_id AND b.status = 'done' AND b.report_required = 1
      AND b.use_date < date('now', '+9 hours')
      AND NOT EXISTS (SELECT 1 FROM activity_reports r
        WHERE r.organization_id = b.organization_id AND r.use_date = b.use_date)
  ) THEN RAISE(ABORT, 'activity_report_required') END;

  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM products p JOIN product_details d ON d.product_id = p.id
    WHERE p.id = NEW.product_id AND p.site = NEW.site AND p.expires >= NEW.use_date
      AND p.stock >= NEW.quantity AND NEW.pickup_date <= NEW.use_date
      AND NEW.pickup_date >= COALESCE(d.pickup_from, NEW.use_date)
      AND NEW.pickup_date <= COALESCE(d.pickup_until, NEW.use_date)
      AND (d.pickup_slot IS NULL OR d.pickup_slot = NEW.slot)
  ) THEN RAISE(ABORT, 'stock_unavailable') END;

  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM product_details WHERE product_id = NEW.product_id AND category = 'tofu'
  ) AND NOT EXISTS (
    SELECT 1 FROM organizations o
    WHERE o.id = NEW.organization_id AND o.usual_attendees IS NOT NULL
      AND NEW.quantity + COALESCE((
        SELECT SUM(b.quantity) FROM bookings b JOIN product_details d ON d.product_id = b.product_id
        WHERE b.organization_id = o.id AND b.use_date = NEW.use_date
          AND b.status IN ('pending', 'done') AND d.category = 'tofu'
      ), 0) <= COALESCE((
        SELECT x.quantity FROM tofu_limit_overrides x
        WHERE x.organization_id = o.id AND x.use_date = NEW.use_date
      ), o.usual_attendees / 2)
  ) THEN RAISE(ABORT, 'tofu_limit_exceeded') END;

  UPDATE products SET stock = stock - NEW.quantity WHERE id = NEW.product_id;
END;
