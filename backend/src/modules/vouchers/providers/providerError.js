/** The provider could not give a definite answer. Safe to ask again later. */
export class ProviderUnavailable extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProviderUnavailable';
  }
}
