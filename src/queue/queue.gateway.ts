import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  MessageBody,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Injectable } from '@nestjs/common';
import * as webpush from 'web-push';

import { PrismaService } from 'src/lib/prisma.service';

type BarberStatusPayload = {
  isOpen: boolean;
  isOnBreak: boolean;
  breakUntil: string | null;
};

@WebSocketGateway({
  cors: {
    origin: '*',
  },
})
@Injectable()
export class QueueGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  constructor(private prisma: PrismaService) {
    webpush.setVapidDetails(
      'mailto:barba.club.barbearia.2010@gmail.com',
      'BDB1nk4hFfUIGFFPuRwU55sRzB-jMnSSYdMKzoC1rkgFfuSMT7CGPn2LM37qmmM_s5J1R6JpbE3S-56q0y5qdG4',
      'FbAQMxAZVC_bJ1IXuwBT6GihgdL1wNBRunmoJwRWx2w',
    );
  }

  private isValidObjectId(value?: string | null) {
    return Boolean(value && /^[a-fA-F0-9]{24}$/.test(value));
  }

  private async getBarbershop() {
    const barbershop = await this.prisma.barbershop.findFirst();
    if (!barbershop) return null;

    if (
      barbershop.is_on_break &&
      barbershop.break_until &&
      barbershop.break_until.getTime() <= Date.now()
    ) {
      return this.prisma.barbershop.update({
        where: { id: barbershop.id },
        data: { is_on_break: false, break_until: null },
      });
    }

    return barbershop;
  }

  private toStatusPayload(barbershop: {
    is_open: boolean;
    is_on_break?: boolean | null;
    break_until?: Date | null;
  }): BarberStatusPayload {
    return {
      isOpen: barbershop.is_open,
      isOnBreak: Boolean(barbershop.is_on_break),
      breakUntil: barbershop.break_until
        ? barbershop.break_until.toISOString()
        : null,
    };
  }

  private emitBarberStatus(payload: BarberStatusPayload) {
    this.server.emit('BARBER_STATUS', payload);
  }

  async handleConnection(client: Socket) {
    const rawBarberId = client.handshake.query.barberId;
    const barberId = Array.isArray(rawBarberId) ? rawBarberId[0] : rawBarberId;

    const queue = await this.getQueue(
      this.isValidObjectId(barberId) ? barberId : undefined,
    );
    const barbershop = await this.getBarbershop();

    client.emit('QUEUE_UPDATED', queue ?? []);
    client.emit(
      'BARBER_STATUS',
      barbershop
        ? this.toStatusPayload(barbershop)
        : { isOpen: false, isOnBreak: false, breakUntil: null },
    );
  }

  handleDisconnect(client: Socket) {
    console.log('Cliente desconectado:', client.id);
  }

  async getQueue(barberId?: string) {
    if (!this.isValidObjectId(barberId)) return [];

    try {
      return await this.prisma.queue.findMany({
        where: { barberId },
        orderBy: { position: 'asc' },
        select: {
          id: true,
          position: true,
          createdAt: true,
          user: {
            select: {
              name: true,
              id: true,
              isAdmin: true,
            },
          },
        },
      });
    } catch (error) {
      console.error('Erro ao buscar fila:', error.message);
      return [];
    }
  }

  @SubscribeMessage('BARBER_STATUS')
  async handleBarberStatus() {
    const barbershop = await this.getBarbershop();

    if (!barbershop) {
      const created = await this.prisma.barbershop.create({
        data: {
          is_open: true,
          opened_at: new Date(),
          is_on_break: false,
          break_until: null,
        },
      });

      await this.sendUpdateBarberStatus(
        'Barbearia aberta ✂️',
        'Já estamos abertos! Venha garantir seu corte e evitar filas.',
      );
      return this.emitBarberStatus(this.toStatusPayload(created));
    }

    if (barbershop.is_on_break) {
      const updated = await this.prisma.barbershop.update({
        where: { id: barbershop.id },
        data: { is_on_break: false, break_until: null },
      });

      await this.sendUpdateBarberStatus(
        'Voltamos do almoço ✂️',
        'O atendimento foi retomado. A fila continua de onde parou.',
      );
      return this.emitBarberStatus(this.toStatusPayload(updated));
    }

    if (barbershop.is_open) {
      const updated = await this.prisma.barbershop.update({
        where: { id: barbershop.id },
        data: {
          is_open: false,
          is_on_break: false,
          break_until: null,
        },
      });

      await this.sendUpdateBarberStatus(
        'Barbearia fechada 🚪',
        'A barbearia fechou no momento. Fique de olho para quando reabrirmos!',
      );
      return this.emitBarberStatus(this.toStatusPayload(updated));
    }

    const updated = await this.prisma.barbershop.update({
      where: { id: barbershop.id },
      data: {
        is_open: true,
        opened_at: new Date(),
        is_on_break: false,
        break_until: null,
      },
    });

    await this.sendUpdateBarberStatus(
      'Barbearia aberta ✂️',
      'Já estamos abertos! Venha garantir seu corte e evitar filas.',
    );

    return this.emitBarberStatus(this.toStatusPayload(updated));
  }

  @SubscribeMessage('START_LUNCH_BREAK')
  async startLunchBreak(@MessageBody() { until }: { until: string }) {
    const breakUntil = new Date(until);
    if (Number.isNaN(breakUntil.getTime()) || breakUntil.getTime() <= Date.now()) {
      return;
    }

    let barbershop = await this.getBarbershop();

    if (!barbershop) {
      barbershop = await this.prisma.barbershop.create({
        data: {
          is_open: true,
          opened_at: new Date(),
          is_on_break: true,
          break_until: breakUntil,
        },
      });
    } else {
      barbershop = await this.prisma.barbershop.update({
        where: { id: barbershop.id },
        data: {
          is_open: true,
          is_on_break: true,
          break_until: breakUntil,
        },
      });
    }

    const timeLabel = breakUntil.toLocaleTimeString('pt-BR', {
      hour: '2-digit',
      minute: '2-digit',
    });

    await this.sendUpdateBarberStatus(
      'Pausa para almoço 🍽️',
      `O atendimento pausou e volta às ${timeLabel}. A fila continua ativa.`,
    );

    return this.emitBarberStatus(this.toStatusPayload(barbershop));
  }

  @SubscribeMessage('END_LUNCH_BREAK')
  async endLunchBreak() {
    const barbershop = await this.getBarbershop();
    if (!barbershop) return;

    const updated = await this.prisma.barbershop.update({
      where: { id: barbershop.id },
      data: { is_on_break: false, break_until: null },
    });

    await this.sendUpdateBarberStatus(
      'Voltamos do almoço ✂️',
      'O atendimento foi retomado. A fila continua de onde parou.',
    );

    return this.emitBarberStatus(this.toStatusPayload(updated));
  }

  @SubscribeMessage('ADD_TO_QUEUE')
  async addToQueue(
    @MessageBody() { userId, barberId }: { userId: string; barberId: string },
  ) {
    if (!this.isValidObjectId(userId) || !this.isValidObjectId(barberId)) {
      console.warn('ADD_TO_QUEUE ignorado: ids inválidos', { userId, barberId });
      return;
    }

    const positionCount = await this.prisma.queue.count({
      where: { barberId },
    });

    await this.prisma.queue.create({
      data: {
        position: positionCount + 1,
        userId,
        barberId,
      },
    });

    this.broadcastQueue(barberId);
  }

  @SubscribeMessage('REMOVE_TO_QUEUE')
  async removeFromQueue(
    @MessageBody() { id, barberId }: { id: string; barberId: string },
  ) {
    if (!this.isValidObjectId(id) || !this.isValidObjectId(barberId)) {
      console.warn('REMOVE_TO_QUEUE ignorado: ids inválidos', { id, barberId });
      return;
    }

    await this.prisma.queue.delete({ where: { id } });

    const remainingQueue = await this.prisma.queue.findMany({
      where: { barberId },
      orderBy: { position: 'asc' },
    });

    for (let i = 0; i < remainingQueue.length; i++) {
      await this.prisma.queue.update({
        where: { id: remainingQueue[i].id },
        data: { position: i + 1 },
      });
    }

    await this.sendUpdateQueuePosition(remainingQueue, barberId);
    this.broadcastQueue(barberId);
  }

  private async broadcastQueue(barberId: string) {
    const queue = await this.getQueue(barberId);
    this.server.emit('QUEUE_UPDATED', queue);
  }

  private async sendPushNotification(
    subscription: any,
    title: string,
    body: string,
  ) {
    if (!subscription) return;

    try {
      await webpush.sendNotification(
        {
          endpoint: subscription.endpoint,
          keys: {
            p256dh: subscription.p256dh,
            auth: subscription.auth,
          },
        },
        JSON.stringify({ title, body, icon: '/icon.png' }),
      );
    } catch (error) {
      if (error.statusCode === 410 || error.statusCode === 404) {
        console.warn('Removendo subscription inválida:', subscription.endpoint);

        await this.prisma.pushSubscription.delete({
          where: { id: subscription.id },
        });
      } else {
        console.error('Erro ao enviar push notification:', error);
      }
    }
  }

  async sendUpdateBarberStatus(title: string, body: string) {
    const subscriptions = await this.prisma.pushSubscription.findMany();

    await Promise.all(
      subscriptions.map((sub) => this.sendPushNotification(sub, title, body)),
    );
  }

  async sendUpdateQueuePosition(remainingQueue, barberId: string) {
    const queue = await this.prisma.queue.findMany({
      where: { barberId },
    });

    const notifications = queue.map(async (item) => {
      const userPosition = remainingQueue.find((qItem) => qItem.id === item.id);
      if (item.position !== userPosition?.position) {
        const subscriptions = await this.prisma.pushSubscription.findMany({
          where: { userId: item.userId },
        });

        if (subscriptions.length > 0) {
          const pushPromises = subscriptions.map((sub) =>
            this.sendPushNotification(
              sub,
              'Mudança na fila',
              `Sua posição na fila agora é #${item?.position}.`,
            ),
          );
          return Promise.all(pushPromises);
        }
      }
    });

    await Promise.all(notifications);
  }
}
