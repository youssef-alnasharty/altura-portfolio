-- Fail on invalid existing rows rather than silently changing physical stock.
ALTER TABLE "Inventory" ADD CONSTRAINT "Inventory_reserved_within_quantity"
  CHECK ("reservedQuantity" >= 0 AND "quantity" >= "reservedQuantity");
