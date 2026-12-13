require('dotenv').config();

module.exports = {
  businessName: process.env.BUSINESS_NAME || 'Saqi Digital Hub',
  adminJid: `${process.env.ADMIN_NUMBER || '923471191229'}@s.whatsapp.net`,
  supplierJid: `${process.env.SUPPLIER_NUMBER || '923141941969'}@s.whatsapp.net`,
  marginRs: 50,
  autoSyncMinutes: 30,
  sessionTimeoutMinutes: 30,
  autoDeliverOnAmountMatch: true,

  payments: [
    {
      id: '1',
      name: '💚 Easypaisa',
      message: `*💚 EASYPAISA PAYMENT DETAILS*

*👤 Account Name:*
> *Muhammad Ali*
*📱 Easypaisa Number:*
> *03471191229*

━━━━━━━━━━━
✅ Send Payment
☑️ Share Screenshot
━━━━━━━━━━━

*✨ 𝐒𝐀𝐐𝐈 𝐃𝐈𝐆𝐈𝐓𝐀𝐋 𝐇𝐔𝐁 ✨*`
    },
    {
      id: '2',
      name: '💎 Upaisa',
      message: `*💎 𝐔𝐏𝐀𝐈𝐒𝐀 𝐏𝐀𝐘𝐌𝐄𝐍𝐓 💎*

👤 𝐌𝐮𝐡𝐚𝐦𝐦𝐚𝐝 𝐀𝐥𝐢
📱 03471191229

⚡ Send Payment & Share Screenshot
🛡️ Fast • Secure • Trusted

*✨ 𝐒𝐀𝐐𝐈 𝐃𝐈𝐆𝐈𝐓𝐀𝐋 𝐇𝐔𝐁 ✨*`
    }
  ]
};
