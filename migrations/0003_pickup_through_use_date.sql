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
      AND p.stock >= NEW.quantity
      AND NEW.pickup_date BETWEEN date('now', '+9 hours') AND NEW.use_date
      AND (d.pickup_from IS NULL OR NEW.pickup_date >= d.pickup_from)
      AND (d.pickup_until IS NULL OR NEW.pickup_date <= d.pickup_until)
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
