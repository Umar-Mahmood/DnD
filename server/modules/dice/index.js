// Dice: server-side rolling (crypto RNG). Results are posted to chat so
// everyone sees the same, untamperable outcome.

import { rollDice } from './parser.js';

const VISIBILITIES = new Set(['public', 'gm', 'self', 'blind']);

export function register({ rooms, services, validate, UserError }) {
  services.dice = {
    /** Roll an expression; throws DiceError (a UserError) on bad input. */
    roll: (expression) => rollDice(expression),
  };

  // visibility: 'public' (default) | 'gm' | 'self' | 'blind'; see chat/visibility.js.
  rooms.on('dice:roll', { rate: 5 }, ({ room, player, data }) => {
    const expression = validate.cleanString(data.expression, { max: 120, field: 'dice expression' });
    const label = validate.cleanString(data.label, { max: 80, allowEmpty: true });
    const requested = typeof data.visibility === 'string' ? data.visibility : 'public';
    if (!VISIBILITIES.has(requested)) throw new UserError('Unknown roll visibility');
    const roll = rollDice(expression);

    if (services.chat) {
      const message = services.chat.post(room.code, { kind: 'roll', author: player, text: label, roll, visibility: requested });
      // A blind roll's result is not returned to the roller.
      const own = services.chat.viewFor ? services.chat.viewFor(message, player) : message;
      return own?.hidden ? { hidden: true, messageId: message.id } : { roll, messageId: message.id };
    }
    // Chat module absent: still deliver the result, to the right people only.
    const event = { author: player, label, roll, ts: Date.now() };
    if (requested === 'public') rooms.emit(room.code, 'dice:rolled', event);
    else {
      const toGM = requested !== 'self';
      const toRoller = requested !== 'blind' && !(toGM && player.role === 'gm'); // a GM already got it via emitToGM
      if (toGM) rooms.emitToGM(room.code, 'dice:rolled', event);
      if (toRoller) rooms.emitToPlayer(room.code, player.id, 'dice:rolled', event);
    }
    return requested === 'blind' && player.role !== 'gm' ? { hidden: true } : { roll };
  });
}
