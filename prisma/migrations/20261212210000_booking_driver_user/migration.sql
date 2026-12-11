-- A driver with finished trips can delete their account (D-055 item 11). A booking's driver
-- now points at the person's `users` row, like its customer, instead of the driver profile.
-- The row stays when the driver side is deleted (without personal details), so past trips,
-- money and fee weeks keep their driver while the profile (name, papers) is removed.
-- Every driver_id already names a users row (a driver profile's user_id is the user's id).

-- DropForeignKey
ALTER TABLE "bookings" DROP CONSTRAINT "bookings_driver_id_fkey";

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
