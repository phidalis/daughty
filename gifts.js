(function (root) {
  const GIFTS = [
    { id: 'makeup_kit', image: 'images/makeup_kit.jpg', name: 'Makeup Kit', price: 699 },
    { id: 'eyeshadow', image: 'images/eyeshadow.jpg', name: 'Eyeshadow Palette', price: 716 },
    { id: 'brush_set', image: 'images/brush_set.jpg', name: 'Makeup Brush Set', price: 295 },
    { id: 'lip_gloss', image: 'images/lip_gloss.jpg', name: 'Lip Gloss / Lipstick', price: 350 },
    { id: 'perfume', image: 'images/perfume.jpg', name: 'Small Perfume', price: 850 },
    { id: 'nails', image: 'images/nails.jpg', name: 'Nails Done', price: 700 },
    { id: 'hair', image: 'images/hair.jpg', name: 'Hair Done', price: 950 },
    { id: 'dress', image: 'images/dress.jpg', name: 'Long Dress', price: 999 },
    { id: 'heels', image: 'images/heels.jpg', name: 'Heels', price: 950 },
    { id: 'handbag', image: 'images/handbag.jpg', name: 'Cute Handbag', price: 950 },
    { id: 'necklace', image: 'images/necklace.jpg', name: 'Necklace Set', price: 650 },
    { id: 'bracelet', image: 'images/bracelet.jpg', name: 'Bracelet', price: 500 },
    { id: 'teddy', image: 'images/teddy.jpg', name: 'Teddy Bear', price: 800 },
    { id: 'roses', image: 'images/roses.jpg', name: 'Rose Bouquet', price: 500 },
    { id: 'choc', image: 'images/choc.jpg', name: 'Chocolate Gift Pack', price: 450 },
    { id: 'phone_cover', image: 'images/phone_cover.jpg', name: 'Phone Cover', price: 700 },
    { id: 'outfit', image: 'images/outfit.jpg', name: 'Cute Outfit Set', price: 999 },
    { id: 'photoshoot', image: 'images/photoshoot.jpg', name: 'Mini Photoshoot', price: 1000 },
    { id: 'cake', image: 'images/cake.jpg', name: 'Small Birthday Cake', price: 950 },
    { id: 'date', image: 'images/date.jpg', name: 'Simple Date', price: 1000 },
    { id: 'sanitary_towels', image: 'images/sanitary_towels.jpg', name: 'Sanitary Towels', price: 700 },
  ];

  const DEFAULT_CAROUSEL = [
    'https://res.cloudinary.com/dpeshx3ty/image/upload/v1779648324/IMG-20260524-WA0017_1_azfwod.jpg',
    'https://res.cloudinary.com/dpeshx3ty/image/upload/v1779648058/wig_hub_products/xu3xr1iltnwy6gwz3nse.jpg',
    'https://res.cloudinary.com/dpeshx3ty/image/upload/v1779648447/IMG-20260524-WA0018_1_qxsfhs.jpg',
  ];

  root.GIFTS = GIFTS;
  root.DEFAULT_CAROUSEL = DEFAULT_CAROUSEL;
  if (typeof module !== 'undefined' && module.exports) module.exports = { GIFTS, DEFAULT_CAROUSEL };
})(typeof window !== 'undefined' ? window : globalThis);
