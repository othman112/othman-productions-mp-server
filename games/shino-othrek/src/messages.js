'use strict';
// Kuwaiti Arabic display texts for every error code in ARCHITECTURE.md.

const ERRORS = {
  bad_message: 'وصلتنا رسالة غلط، جرّب مرة ثانية.',
  rate_limited: 'شوي شوي! استنى ثانية وجرّب.',
  room_not_found: 'ما لقينا هالغرفة. تأكد من الكود.',
  room_closed: 'الهوست سكّر الغرفة.',
  room_full: 'الغرفة فل، ما فيها مكان.',
  name_taken: 'هالاسم مأخوذ، اختار اسم ثاني.',
  name_invalid: 'اكتب اسمك (من حرف لين ٢٠ حرف).',
  match_in_progress: 'الماتش بادي، استنى الماتش الياي.',
  bad_token: 'الجلسة انتهت، ادخل الغرفة من جديد.',
  not_host: 'بس الهوست يقدر يسوي هالشي.',
  not_enough_players: 'لازم ٣ لاعبين على الأقل متصلين.',
  wrong_phase: 'مو وقتها الحين.',
  stale: 'هالجولة خلصت.',
  already_submitted: 'دزّيت عذرك من قبل.',
  already_voted: 'صوّت من قبل.',
  own_excuse: 'ما تقدر تصوّت حق عذرك!',
  text_invalid: 'العذر لازم يكون من حرف لين ١٤٠ حرف.',
  not_in_match: 'إنت مو لاعب بهالماتش.',
  unknown_excuse: 'هالعذر مو موجود.',
};

// Internal reasons that travel under a protocol code from ARCHITECTURE.md.
const PROTOCOL_CODE = { room_closed: 'room_not_found', rate_limited: 'bad_message' };

function errorMsg(reason) {
  return { t: 'error', code: PROTOCOL_CODE[reason] || reason, message: ERRORS[reason] || ERRORS.bad_message };
}

module.exports = { ERRORS, errorMsg };
