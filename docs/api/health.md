# Cleanup and health

Cleanup counts removed messages, not the associated decision and delivery rows. It removes only fully sent history outside retention. [Operation order and recovery](../operations.md#delivery-and-recovery)

A 503 health response can mean D1 is unavailable **or** D1 is connected but no recent scan has completed. Check the database and scheduler separately. A recent successful scan gives 200, even if it had no work. The due count includes expired leases awaiting recovery, not terminal failures. Health does not validate management credentials.
