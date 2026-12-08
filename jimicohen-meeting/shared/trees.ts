/**
 * What people read about the trees, in one place so the page, the emails, the texts and the call agree.
 *
 * One tree is counted for every meeting that was attended (server/lib/trees.ts). Trees go into the ground
 * through Treegens, in batches, so the wording about a meeting still to come says "gets planted", never
 * that it already has been.
 */

/** What a plan gives back, said wherever the price is said. */
export const TREE_PLAN_LINE = 'We plant one tree for every meeting your guests show up to.';

/** The booking confirmation page, the confirmation email and the booking's own page before the meeting. */
export const TREE_PROMISE = 'Show up, and one tree gets planted in your name through Treegens. Miss the meeting, and it does not.';
/** Reminder emails. */
export const TREE_REMINDER = 'One more reason to be there: when you show up, one tree gets planted in your name through Treegens.';
/** Reminder texts: as short as it can be said, texts are counted in characters. Left out when the text has no room for it. */
export const TREE_REMINDER_SMS = 'Show up, plant a tree.';
/** The reminder call, said right after the time of the meeting. */
export const TREE_REMINDER_CALL = 'When you show up, a tree gets planted in your name.';
/** The booking's own page once the tree has been counted. */
export const TREE_PLANTED = 'A tree was planted for this meeting. Thank you for showing up.';
