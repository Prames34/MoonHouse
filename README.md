# MoonHouse
Restaurant management: admin, waiter, kitchen. Realtime via Socket.IO. Data in db.json.

    npm install && npm start   # http://localhost:3000

Seed logins: admin/admin123, waiter/waiter123, chef/chef123. Change them in Admin > Staff.

## QR self-order

Set the public site URL in Admin > Settings, then use **Print table QR codes** in the Tables tab. Each table gets a permanent QR code. Customers can scan it to view the available menu, add item and kitchen notes, and send an order to the kitchen. The public URL must be reachable from customer phones; `localhost` only works on the server itself.
