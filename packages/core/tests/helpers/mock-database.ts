import type { Command, DatabaseAdapter, Device, Policy } from '../../src/types';

// Mock Database Adapter
export function createMockDatabaseAdapter(): DatabaseAdapter {
  const devices = new Map<string, Device>();
  const policies = new Map<string, Policy>();
  const commands = new Map<string, Command>();
  let idCounter = 0;

  return {
    // Devices
    async findDevice(id: string) {
      return devices.get(id) || null;
    },
    async findDeviceByEnrollmentId(enrollmentId: string) {
      return Array.from(devices.values()).find((d) => d.enrollmentId === enrollmentId) || null;
    },
    async listDevices() {
      return {
        devices: Array.from(devices.values()),
        total: devices.size,
        limit: 100,
        offset: 0,
      };
    },
    async createDevice(data) {
      const device: Device = {
        id: `device_${++idCounter}`,
        enrollmentId: data.enrollmentId,
        status: 'enrolled',
        model: data.model,
        manufacturer: data.manufacturer,
        osVersion: data.osVersion,
        serialNumber: data.serialNumber,
        policyId: data.policyId,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      devices.set(device.id, device);
      return device;
    },
    async updateDevice(id: string, data) {
      const device = devices.get(id);
      if (!device) throw new Error('Device not found');
      const updated = { ...device, ...data, updatedAt: new Date() };
      devices.set(id, updated);
      return updated;
    },
    async deleteDevice(id: string) {
      devices.delete(id);
    },
    async countDevices() {
      return devices.size;
    },

    // Policies
    async findPolicy(id: string) {
      return policies.get(id) || null;
    },
    async findDefaultPolicy() {
      return Array.from(policies.values()).find((p) => p.isDefault) || null;
    },
    async listPolicies() {
      return Array.from(policies.values());
    },
    async createPolicy(data) {
      const policy: Policy = {
        id: `policy_${++idCounter}`,
        name: data.name,
        description: data.description,
        isDefault: data.isDefault || false,
        settings: data.settings,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      policies.set(policy.id, policy);
      return policy;
    },
    async updatePolicy(id: string, data) {
      const policy = policies.get(id);
      if (!policy) throw new Error('Policy not found');
      const updated = { ...policy, ...data, updatedAt: new Date() };
      policies.set(id, updated);
      return updated;
    },
    async deletePolicy(id: string) {
      policies.delete(id);
    },

    // Applications
    async findApplication() {
      return null;
    },
    async findApplicationByPackage() {
      return null;
    },
    async listApplications() {
      return [];
    },
    async createApplication(data) {
      return {
        ...data,
        id: 'app_1',
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any;
    },
    async updateApplication() {
      return {} as any;
    },
    async deleteApplication() {},

    // Commands
    async findCommand(id: string) {
      return commands.get(id) || null;
    },
    async listCommands() {
      return Array.from(commands.values());
    },
    async createCommand(data) {
      const command: Command = {
        id: `cmd_${++idCounter}`,
        deviceId: data.deviceId,
        type: data.type,
        payload: data.payload,
        status: 'pending',
        createdAt: new Date(),
      };
      commands.set(command.id, command);
      return command;
    },
    async updateCommand(id: string, data) {
      const command = commands.get(id);
      if (!command) return null;
      const updated = { ...command, ...data };
      commands.set(id, updated);
      return updated;
    },
    async getPendingCommands(deviceId: string) {
      // Include 'pending' and 'sent' - both are awaiting device acknowledgment
      return Array.from(commands.values()).filter(
        (c) => c.deviceId === deviceId && (c.status === 'pending' || c.status === 'sent'),
      );
    },

    // Events
    async createEvent(event) {
      return { ...event, id: `event_${Date.now()}`, createdAt: new Date() } as any;
    },
    async listEvents() {
      return [];
    },

    // Groups
    async findGroup() {
      return null;
    },
    async listGroups() {
      return [];
    },
    async createGroup(data) {
      return { ...data, id: 'group_1', createdAt: new Date(), updatedAt: new Date() } as any;
    },
    async updateGroup() {
      return {} as any;
    },
    async deleteGroup() {},
    async listDevicesInGroup() {
      return [];
    },
    async addDeviceToGroup() {},
    async removeDeviceFromGroup() {},
    async getDeviceGroups() {
      return [];
    },

    // Push Tokens
    async findPushToken() {
      return null;
    },
    async upsertPushToken(data) {
      return {
        ...data,
        id: 'pt_1',
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any;
    },
    async deletePushToken() {},
  };
}
