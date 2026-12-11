-- Saved places (CPlaces): "Warehouse" is its own kind. Like shops and other saved places a
-- customer can keep many; home and work stay one each (kept by the service).

-- AlterEnum
ALTER TYPE "PlaceKind" ADD VALUE 'warehouse';
