Mall Online - updates

Replace the existing app.js, index.html, seller.html, and shop.html with the files in this folder. style.css is included unchanged for a complete package.

Firebase Realtime Database rules:
Merge the contents of categories.rules.snippet.json into the existing top-level "rules" object in Firebase Realtime Database > Rules. Do not replace your complete existing rules with this fragment; preserve all current rules for other paths.

Categories schema:
categories/{categoryId}/name
categories/{categoryId}/subcategories/{subcategoryId}

Discount-store rule:
A store appears in the discount-store list only when at least 3 products for that store are approved and have a valid discountPrice > 0 and discountPrice < price. This is computed from approved products in both admin and shop; no manual store checkbox is used.
