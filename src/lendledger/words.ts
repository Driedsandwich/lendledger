// Word lists that two rules must agree on. D1 (is this a damage report?) and D3 (what condition came back?) used to keep
// their own copies, and the copies drifted apart ("loose" was in neither; "smashed" only in D3). One source now.

/** Words that say a thing is damaged or defective. Used (with negation checks) by D3 and as a signal by D1. */
export const DAMAGE_SOURCE = String.raw`broken|broke|damaged?|cracked|smashed|dented|not working|stopped working|doesn'?t work|isn'?t working|faulty|malfunction\w*|kharab|toot (?:gaya|gayi)|tut (?:gaya|gayi)|loose|wobbly|wobbl(?:es|ing)|bent|torn|snapped|jammed|chipped|frayed|leaking|scratched|rattl(?:es|ing)|(?:came|come|fell|falling) off|won'?t (?:turn on|charge|power on|start)|not charging`;
