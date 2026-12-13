# MoonHouse
Restaurant management: admin, waiter, kitchen. Realtime via Socket.IO. Data in db.json.

    npm install && npm start   # http://localhost:3000

Seed logins: admin/admin123, waiter/waiter123, chef/chef123. Change them in Admin > Staff.

## QR self-order

Set the public site URL in Admin > Settings, then use **Print table QR codes** in the Tables tab. Each table gets a permanent QR code. Customers can scan it to view the available menu and add item and kitchen notes. To submit an order they must also enter the current six-digit guest code, which staff can see in Admin > Tables or the Waiter POS after selecting a table. Give the code to seated guests verbally; it is not encoded in or printed with the QR. It rotates after bill payment, and staff can rotate it early if needed. The public URL must be reachable from customer phones; `localhost` only works on the server itself.

For automatic KOT/BOT printing with a hosted site such as Render, the server queues tickets for the local print agent automatically. When testing with VirtualPOSPrinter on the same computer as the agent, set the Kitchen and Bar printer IPs in Admin > Settings to `127.0.0.1` and port `9100` (or leave the IP blank on Render to use that test-printer default). Set the Bill printer the same way if you also want invoices printed. Keep the print agent running on that computer:

```powershell
$env:PRINT_SERVER_URL = 'https://moonhouse.onrender.com'
$env:PRINT_USERNAME = 'admin'
$env:PRINT_PASSWORD = 'your-admin-password'
npm run print-agent
```

The agent loads `PRINT_SERVER_URL`, `PRINT_USERNAME`, and `PRINT_PASSWORD` from a project-root `.env` file (or from the process environment). It sends each queued KOT/BOT once and acknowledges it to the hosted server. Keep the agent running while the restaurant is open.

## POS payments and guest services

Waiter > POS lets staff open tables, send items to the kitchen, and settle an order by cash, Fonepay, or card. Settling creates a numbered invoice that can be printed from the browser or sent to the configured bill printer. Cash change and Fonepay transaction references are recorded in the invoice and sales ledger. Fonepay payment confirmation is manual: configure the merchant name and HTTPS static QR image URL in Admin > Settings, verify the payment in the merchant app, then enter its transaction reference.

Waiter > Open orders and Invoices provide searchable POS lists. Admin > Orders & invoices provides an all-order view. The public `/guest.html` page supports room booking requests, dining table reservations, and guest feedback; manage room reservations, dining bookings, and feedback under the corresponding Admin tabs.

## Menu photos

In Admin > Menu, add a name, category, and price, then choose Upload photo or Use camera before adding the item. Photos are resized and saved with the menu item; they appear in the waiter POS and QR customer menu. The camera option requires browser camera permission and HTTPS (Render already uses HTTPS). Image files are stored under `public/uploads`.
