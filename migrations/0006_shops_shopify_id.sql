-- shops.id becomes Shopify's numeric shop ID (rows are moved over by the app on the
-- shop's next request, see adoptShopifyShopId). The previous generated ID is kept here
-- so data stored under it outside D1 (KV backups) is still found.
ALTER TABLE `shops` ADD `legacy_id` text;
