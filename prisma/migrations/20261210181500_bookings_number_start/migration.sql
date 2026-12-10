-- Trip numbers start at TX-20501, also after the test database restarts its counters
-- (TRUNCATE … RESTART IDENTITY goes back to the sequence's START value).
ALTER SEQUENCE "bookings_number_seq" START WITH 20501;
