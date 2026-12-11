-- D-081: staff still see who drove a deleted driver's old trips.
ALTER TABLE "users" ADD COLUMN "former_driver_name" TEXT;
