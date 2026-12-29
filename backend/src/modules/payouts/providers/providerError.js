/** No usable answer: the money may or may not have moved. Ask again; never pay again or give it back. */
export class PayoutUnavailable extends Error {
  /** `notSent`: the partner turned us away before looking at it, so this try moved nothing.
   *  `refused`: a repeat was refused, and the partner shows no first one. */
  constructor(message, { notSent = false, refused = false } = {}) {
    super(message);
    this.notSent = notSent;
    this.refused = refused;
    this.name = 'PayoutUnavailable';
  }
}
