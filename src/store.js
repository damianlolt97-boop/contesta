// Tiny JSON-file store for calls, bookings and messages. Enough for one shop; swap for a DB later.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class Store {
  constructor(dir) {
    this.file = path.join(dir, 'store.json');
    fs.mkdirSync(dir, { recursive: true });
    this.data = { bookings: [], messages: [], calls: [] };
    if (fs.existsSync(this.file)) {
      try {
        this.data = { ...this.data, ...JSON.parse(fs.readFileSync(this.file, 'utf8')) };
      } catch {
        // Corrupt file: keep a copy and start fresh rather than crash a live phone line.
        fs.copyFileSync(this.file, this.file + '.corrupt-' + Date.now());
      }
    }
  }

  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  id() {
    return crypto.randomBytes(4).toString('hex');
  }

  addBooking(b) {
    const booking = { id: this.id(), status: 'confirmed', createdAt: new Date().toISOString(), ...b };
    this.data.bookings.push(booking);
    this.save();
    return booking;
  }

  activeBookings() {
    return this.data.bookings.filter((b) => b.status === 'confirmed');
  }

  cancelBooking(id) {
    const b = this.data.bookings.find((x) => x.id === id && x.status === 'confirmed');
    if (!b) return null;
    b.status = 'cancelled';
    b.cancelledAt = new Date().toISOString();
    this.save();
    return b;
  }

  findBookingsByPhone(phone) {
    const digits = String(phone || '').replace(/\D/g, '').slice(-10);
    if (!digits) return [];
    return this.activeBookings().filter((b) => String(b.phone || '').replace(/\D/g, '').slice(-10) === digits);
  }

  addMessage(m) {
    const msg = { id: this.id(), createdAt: new Date().toISOString(), ...m };
    this.data.messages.push(msg);
    this.save();
    return msg;
  }

  upsertCall(callSid, patch) {
    let call = this.data.calls.find((c) => c.callSid === callSid);
    if (!call) {
      call = { callSid, startedAt: new Date().toISOString(), transcript: [] };
      this.data.calls.push(call);
    }
    Object.assign(call, patch);
    this.save();
    return call;
  }

  getCall(callSid) {
    return this.data.calls.find((c) => c.callSid === callSid) || null;
  }
}
