import { createServer, Server as HttpServer } from 'http';
import { AddressInfo } from 'net';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import passport from 'passport';
import type { Server } from 'socket.io';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import actionsRouter from '../../Routes/actions';
import DriversRouter from '../../src/api/Drivers';
import { registerJwtStrategy } from '../../src/api/Auth/strategies';
import { Driver } from '../../src/models/DriverModel';
import { Trip } from '../../src/models/TripModel';
import UserModel from '../../src/models/userModel';
import { setupSocket } from '../../Utils/SocketIO';
import { generateAccessToken } from '../../Utils/tokenUtils';
import { requireOrSkip } from '../support/infra';
import { dropTestDatabase } from '../support/safety';

export const SECRET = process.env.ACCESS_TOKEN_SECRET || 'access-secret';
// Per-process database so parallel runs (e.g. an IDE jest --watch) do not collide.
export const DB_URI = process.env.TEST_DB_URI || `mongodb://127.0.0.1:27017/byatjo_jest_security_${process.pid}`;

export type Role = 'user' | 'driver' | 'admin';
export const USERS: Record<string, Role> = {
  rider1: 'user',
  rider2: 'user',
  cap1: 'driver',
  cap2: 'driver',
  admin1: 'admin',
  disabled1: 'user',
};

export const token = (id: string, role: Role = USERS[id] ?? 'user', extra: Record<string, unknown> = {}) =>
  extra && Object.keys(extra).length
    ? jwt.sign({ id, email: `${id}@test.local`, name: id, role, ...extra }, SECRET)
    : generateAccessToken({ id, email: `${id}@test.local`, name: id, role });

export const expiredToken = (id: string) =>
  jwt.sign({ id, email: `${id}@test.local`, name: id, role: USERS[id], exp: Math.floor(Date.now() / 1000) - 60 }, SECRET);
export const wrongSecretToken = (id: string) => jwt.sign({ id, email: `${id}@test.local`, name: id, role: USERS[id] }, 'not-the-secret');
export const oldToken = (id: string, ageSec: number) =>
  jwt.sign({ id, email: `${id}@test.local`, name: id, role: USERS[id], iat: Math.floor(Date.now() / 1000) - ageSec }, SECRET);

export const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

export const connectDb = async (): Promise<boolean> => {
  try {
    await mongoose.connect(DB_URI, { serverSelectionTimeoutMS: 2000 });
    return true;
  } catch (e) {
    requireOrSkip('mongo', `${DB_URI}: ${(e as Error).message}`);
    return false;
  }
};

export const seed = async () => {
  await dropTestDatabase(mongoose.connection);
  await Promise.all([Trip.init(), Driver.init(), UserModel.init()]);
  await UserModel.collection.insertMany(
    Object.entries(USERS).map(([userID, role]) => ({
      userID,
      role,
      active: userID !== 'disabled1',
      isVerified: true,
      contactInfo: { email: { value: `${userID}@test.local`, verified: true } },
    })),
  );
  await Driver.create([{ driverId: 'cap1', online: true }, { driverId: 'cap2', online: true }]);
};

const at = { lat: 32.88, lng: 13.19 };
const ACTIVE = ['accepted', 'driver_on_the_way', 'driver_arrived', 'running'];
/**
 * Creates a trip. A driver may hold only one active trip
 * (one_active_trip_per_driver), so an earlier active trip of the same driver
 * is completed first.
 */
export const makeTrip = async (over: Record<string, unknown> = {}) => {
  if (over.driverId && ACTIVE.includes(String(over.status)))
    await Trip.updateMany({ driverId: over.driverId, status: { $in: ACTIVE } }, { $set: { status: 'completed' } });
  return Trip.create({ riderId: 'rider1', pickup: at, dropoff: { lat: 32.9, lng: 13.2 }, status: 'requested', fare: 0, ...over });
};

export interface TestServer {
  app: express.Express;
  http: HttpServer;
  io: Server;
  url: string;
  close: () => Promise<void>;
}

/** Real routers, real passport JWT strategy, real Socket.IO handlers. */
export const startServer = async (): Promise<TestServer> => {
  const app = express();
  app.use(express.json());
  registerJwtStrategy(passport);
  app.use(passport.initialize());
  app.use('/api', actionsRouter);
  app.use('/api', DriversRouter);
  const http = createServer(app);
  const io = setupSocket(http, app);
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return {
    app,
    http,
    io,
    url,
    close: async () => {
      await new Promise((r) => io.close(() => r(undefined)));
    },
  };
};

export type TestSocket = ClientSocket & { events: { ev: string; p: any }[] };

export const connect = (url: string, opts: { token?: string } = {}) =>
  new Promise<TestSocket>((resolve, reject) => {
    const s = ioClient(url, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      ...(opts.token ? { auth: { token: opts.token } } : {}),
    }) as TestSocket;
    s.events = [];
    s.onAny((ev, p) => s.events.push({ ev, p }));
    s.once('connect', () => resolve(s));
    s.once('connect_error', (err: any) => reject(err));
  });

export const call = (s: ClientSocket, ev: string, data: any, timeoutMs = 3000) =>
  new Promise<any>((resolve) => {
    const t = setTimeout(() => resolve({ timeout: true }), timeoutMs);
    s.emit(ev, data, (res: any) => {
      clearTimeout(t);
      resolve(res);
    });
  });

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
