import { DataSource } from 'typeorm';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PhonebookService } from './phonebook.service';
import { PhonebookGroup } from './entities/phonebook-group.entity';
import { PhonebookContact } from './entities/phonebook-contact.entity';
import { ActorContext } from '../auth/actor-context';
import { SessionStatus } from '../session/entities/session.entity';
import { Contact } from '../../engine/interfaces/whatsapp-engine.interface';

const ownerA: ActorContext = { ownerId: 'user-a', isAdmin: false, allowedSessions: null };
const ownerB: ActorContext = { ownerId: 'user-b', isAdmin: false, allowedSessions: null };
const admin: ActorContext = { ownerId: 'admin-1', isAdmin: true, allowedSessions: null };

describe('PhonebookService', () => {
  let dataSource: DataSource;
  let service: PhonebookService;
  let sessions: { findOne: jest.Mock };
  let waContacts: { getAllContacts: jest.Mock };

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [PhonebookGroup, PhonebookContact],
      synchronize: true,
    });
    await dataSource.initialize();
    sessions = { findOne: jest.fn() };
    waContacts = { getAllContacts: jest.fn() };
    service = new PhonebookService(
      dataSource.getRepository(PhonebookGroup),
      dataSource.getRepository(PhonebookContact),
      sessions as never,
      waContacts as never,
    );
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await dataSource.getRepository(PhonebookContact).clear();
    await dataSource.getRepository(PhonebookGroup).clear();
    sessions.findOne.mockReset().mockResolvedValue({ id: 'sess-1', name: 'Main Device', status: SessionStatus.READY });
    waContacts.getAllContacts.mockReset().mockResolvedValue([]);
  });

  describe('groups', () => {
    it('creates and lists groups with contact counts', async () => {
      const group = await service.createGroup(ownerA, 'TEM');
      expect(group.contactCount).toBe(0);
      await service.createContacts(ownerA, [{ name: 'Budi', phone: '081234567890', groupId: group.id }]);

      const groups = await service.listGroups(ownerA);
      expect(groups).toHaveLength(1);
      expect(groups[0].contactCount).toBe(1);
    });

    it('rejects a duplicate group name for the same owner with 409, allows it for another owner', async () => {
      await service.createGroup(ownerA, 'TEM');
      await expect(service.createGroup(ownerA, 'TEM')).rejects.toBeInstanceOf(ConflictException);
      await expect(service.createGroup(ownerB, 'TEM')).resolves.toBeDefined();
    });

    it('scopes groups per owner; admins see all', async () => {
      await service.createGroup(ownerA, 'A-group');
      await service.createGroup(ownerB, 'B-group');
      expect((await service.listGroups(ownerA)).map(g => g.name)).toEqual(['A-group']);
      expect((await service.listGroups(admin)).map(g => g.name).sort()).toEqual(['A-group', 'B-group']);
    });

    it('deleting a group ungroups its contacts instead of deleting them', async () => {
      const group = await service.createGroup(ownerA, 'TEM');
      await service.createContacts(ownerA, [{ name: 'Budi', phone: '081234567890', groupId: group.id }]);

      await service.deleteGroup(ownerA, group.id);

      const { data, total } = await service.listContacts(ownerA);
      expect(total).toBe(1);
      expect(data[0].groupId).toBeNull();
      await expect(service.findGroup(ownerA, group.id)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('renaming to a taken name conflicts', async () => {
      await service.createGroup(ownerA, 'One');
      const two = await service.createGroup(ownerA, 'Two');
      await expect(service.updateGroup(ownerA, two.id, 'One')).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('createContacts', () => {
    it('normalizes phones, stores variables, and reports counts', async () => {
      const result = await service.createContacts(ownerA, [
        { name: 'Budi', phone: '0812-3456-7890', variables: { var1: 'Jakarta' } },
        { name: 'Siti', phone: '+62 821 9876 5432' },
      ]);
      expect(result).toEqual({ created: 2, skipped: 0, errors: [] });

      const { data } = await service.listContacts(ownerA);
      const phones = data.map(c => c.phone).sort();
      expect(phones).toEqual(['6281234567890', '6282198765432']);
      expect(data.find(c => c.name === 'Budi')?.variables).toEqual({ var1: 'Jakarta' });
    });

    it('skips duplicates within the payload and against existing rows (first wins)', async () => {
      await service.createContacts(ownerA, [{ name: 'Budi', phone: '081234567890' }]);
      const result = await service.createContacts(ownerA, [
        { name: 'Budi Lagi', phone: '+6281234567890' }, // same normalized phone → skip
        { name: 'Siti', phone: '082198765432' },
        { name: 'Siti Duplikat', phone: '082198765432' }, // payload repeat → skip
      ]);
      expect(result).toEqual({ created: 1, skipped: 2, errors: [] });
      const { data, total } = await service.listContacts(ownerA);
      expect(total).toBe(2);
      expect(data.find(c => c.phone === '6281234567890')?.name).toBe('Budi');
    });

    it('reports invalid phones and unknown groups as per-row errors', async () => {
      const result = await service.createContacts(ownerA, [
        { name: 'Bad', phone: 'abc' },
        { name: 'NoGroup', phone: '081234567890', groupId: 'missing-group' },
        { name: 'Good', phone: '082198765432' },
      ]);
      expect(result.created).toBe(1);
      expect(result.errors).toHaveLength(2);
      expect(result.errors[0].phone).toBe('abc');
      expect(result.errors[0].reason).toMatch(/Invalid phone number/);
      expect(result.errors[1].reason).toMatch(/Group 'missing-group' not found/);
    });

    it('the same phone under another owner is not a duplicate', async () => {
      await service.createContacts(ownerA, [{ phone: '081234567890' }]);
      const result = await service.createContacts(ownerB, [{ phone: '081234567890' }]);
      expect(result.created).toBe(1);
    });
  });

  describe('listContacts / updateContact / deleteContact', () => {
    it('filters by group and search, paginates with total', async () => {
      const group = await service.createGroup(ownerA, 'TEM');
      await service.createContacts(ownerA, [
        { name: 'Budi Santoso', phone: '081234567890', groupId: group.id },
        { name: 'Siti Rahayu', phone: '082198765432', groupId: group.id },
        { name: 'Andi Wijaya', phone: '083311122233' },
      ]);

      expect((await service.listContacts(ownerA, { groupId: group.id })).total).toBe(2);
      expect((await service.listContacts(ownerA, { search: 'santoso' })).total).toBe(1);
      expect((await service.listContacts(ownerA, { search: '8219' })).total).toBe(1);
      const page = await service.listContacts(ownerA, { limit: 2, offset: 2 });
      expect(page.total).toBe(3);
      expect(page.data).toHaveLength(1);
    });

    it('an invisible groupId 404s instead of returning an empty page', async () => {
      const groupB = await service.createGroup(ownerB, 'B-group');
      await expect(service.listContacts(ownerA, { groupId: groupB.id })).rejects.toBeInstanceOf(NotFoundException);
    });

    it('updates fields, ungroups with null, and conflicts on a taken phone', async () => {
      const group = await service.createGroup(ownerA, 'TEM');
      await service.createContacts(ownerA, [
        { name: 'Budi', phone: '081234567890', groupId: group.id },
        { name: 'Siti', phone: '082198765432' },
      ]);
      const { data } = await service.listContacts(ownerA);
      const budi = data.find(c => c.name === 'Budi') as PhonebookContact;

      const updated = await service.updateContact(ownerA, budi.id, { name: 'Budi S.', groupId: null });
      expect(updated.name).toBe('Budi S.');
      expect(updated.groupId).toBeNull();

      await expect(service.updateContact(ownerA, budi.id, { phone: '082198765432' })).rejects.toBeInstanceOf(
        ConflictException,
      );
      await expect(service.updateContact(ownerA, budi.id, { phone: 'abc' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('contacts of another owner are invisible (404) to non-admins', async () => {
      await service.createContacts(ownerB, [{ name: 'Siti', phone: '082198765432' }]);
      const { data } = await service.listContacts(ownerB);
      await expect(service.findContact(ownerA, data[0].id)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.findContact(admin, data[0].id)).resolves.toBeDefined();
    });
  });

  describe('import / export', () => {
    it('imports header CSV into a group', async () => {
      const group = await service.createGroup(ownerA, 'TEM');
      const result = await service.importContacts(
        ownerA,
        'name,phone,var1\nBudi,081234567890,Jakarta\nSiti,082198765432,Bandung\n',
        { groupId: group.id },
      );
      expect(result).toEqual({ created: 2, skipped: 0, errors: [] });
      expect((await service.listContacts(ownerA, { groupId: group.id })).total).toBe(2);
    });

    it('imports Fonnte pipe lines (number|name|var1)', async () => {
      const result = await service.importContacts(ownerA, '081234567890|Budi|Jakarta\n082198765432|Siti|Bandung');
      expect(result.created).toBe(2);
      const { data } = await service.listContacts(ownerA, { search: 'Budi' });
      expect(data[0].variables).toEqual({ var1: 'Jakarta' });
    });

    it('rejects an empty file and an invisible group', async () => {
      await expect(service.importContacts(ownerA, '  \n')).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.importContacts(ownerA, '081234567890|Budi', { groupId: 'nope' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('exports name,phone,var1..varN plus named columns', async () => {
      await service.createContacts(ownerA, [
        { name: 'Budi', phone: '081234567890', variables: { var2: 'Premium', city: 'Jakarta' } },
        { name: 'Siti', phone: '082198765432', variables: { var1: 'Bandung' } },
      ]);
      const csv = await service.exportContactsCsv(ownerA);
      const lines = csv.trim().split('\n');
      expect(lines[0]).toBe('name,phone,var1,var2,city');
      expect(lines).toContain('Budi,6281234567890,,Premium,Jakarta');
      expect(lines).toContain('Siti,6282198765432,Bandung,,');
    });

    it('the import template round-trips through import', async () => {
      const result = await service.importContacts(ownerA, service.importTemplateCsv());
      expect(result.created).toBe(2);
    });

    it('imports an XLSX file by magic bytes, merging per-row errors', async () => {
      const ExcelJS = (await import('exceljs')).default;
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Contacts');
      sheet.addRow(['Name', 'Phone', 'Variable']);
      sheet.addRow(['Budi', '081234567890', 'Jakarta']);
      sheet.addRow(['Budi Lagi', '+6281234567890', 'Dupe']);
      sheet.addRow(['Rusak', 81234567890.5, 'Lossy']);
      const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

      const result = await service.importContactsFile(ownerA, { buffer, originalname: 'contacts.xlsx' });
      expect(result.created).toBe(1);
      expect(result.skipped).toBe(1);
      expect(result.errors).toEqual([
        { phone: '81234567890.5', reason: 'phone stored as number lost precision, format as text' },
      ]);
      const { data } = await service.listContacts(ownerA, { search: 'Budi' });
      expect(data[0].phone).toBe('6281234567890');
      expect(data[0].variables).toEqual({ var1: 'Jakarta' });
    });

    it('rejects a corrupt XLSX and an .xlsx claim without zip magic', async () => {
      const corrupt = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('garbage')]);
      await expect(
        service.importContactsFile(ownerA, { buffer: corrupt, originalname: 'x.xlsx' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.importContactsFile(ownerA, { buffer: Buffer.from('name,phone'), originalname: 'x.xlsx' }),
      ).rejects.toThrow(/claims to be XLSX/);
    });

    it('exports XLSX that re-imports cleanly (round-trip)', async () => {
      await service.createContacts(ownerA, [
        { name: 'Budi', phone: '081234567890', variables: { var1: 'Jakarta' } },
        { name: 'Siti', phone: '082198765432', variables: { var1: 'Bandung' } },
      ]);
      const xlsx = await service.exportContactsXlsx(ownerA);
      const result = await service.importContactsFile(ownerB, { buffer: xlsx, originalname: 'export.xlsx' });
      expect(result).toEqual({ created: 2, skipped: 0, errors: [] });
      const { data } = await service.listContacts(ownerB, { search: 'Siti' });
      expect(data[0].phone).toBe('6282198765432');
      expect(data[0].variables).toEqual({ var1: 'Bandung' });
    });

    it('parseContactsFile returns send targets without saving any contact (group-less Excel send)', async () => {
      const ExcelJS = (await import('exceljs')).default;
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Contacts');
      sheet.addRow(['Name', 'Phone', 'Variable', 'Variable']);
      sheet.addRow(['Budi', '081234567890', 'INV-001', 'Rp150.000']);
      sheet.addRow(['Budi Lagi', '+6281234567890', 'INV-002', 'Rp200.000']);
      sheet.addRow(['Rusak', 'bukan-nomor', 'X', 'Y']);
      const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

      const result = await service.parseContactsFile({ buffer, originalname: 'contacts.xlsx' });
      // Same number on two rows = two send targets (Fonnte per-row send), order kept.
      expect(result.targets).toEqual([
        { phone: '6281234567890', name: 'Budi', variables: { var1: 'INV-001', var2: 'Rp150.000' } },
        { phone: '6281234567890', name: 'Budi Lagi', variables: { var1: 'INV-002', var2: 'Rp200.000' } },
      ]);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].phone).toBe('bukan-nomor');
      // Nothing persisted: the phonebook stays empty for this owner.
      const { data, total } = await service.listContacts(ownerA);
      expect(total).toBe(0);
      expect(data).toEqual([]);
    });

    it('the XLSX import template round-trips through file import', async () => {
      const template = await service.importTemplateXlsx();
      const result = await service.importContactsFile(ownerA, { buffer: template, originalname: 'template.xlsx' });
      expect(result.created).toBe(2);
    });
  });

  describe('target resolution helpers', () => {
    it('resolveContactsByIds preserves request order and names missing ids', async () => {
      await service.createContacts(ownerA, [
        { name: 'Budi', phone: '081234567890' },
        { name: 'Siti', phone: '082198765432' },
      ]);
      const { data } = await service.listContacts(ownerA);
      const budi = data.find(c => c.name === 'Budi') as PhonebookContact;
      const siti = data.find(c => c.name === 'Siti') as PhonebookContact;

      const resolved = await service.resolveContactsByIds(ownerA, [siti.id, budi.id]);
      expect(resolved.map(c => c.name)).toEqual(['Siti', 'Budi']);
      await expect(service.resolveContactsByIds(ownerA, [budi.id, 'missing'])).rejects.toThrow(/missing/);
    });

    it('resolveGroupContacts returns group members and 404s on an invisible group', async () => {
      const group = await service.createGroup(ownerA, 'TEM');
      await service.createContacts(ownerA, [{ name: 'Budi', phone: '081234567890', groupId: group.id }]);
      expect((await service.resolveGroupContacts(ownerA, group.id)).map(c => c.name)).toEqual(['Budi']);
      await expect(service.resolveGroupContacts(ownerB, group.id)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('upsertContact / findContactByPhone', () => {
    it('creates, then updates the same row (name refresh, variable merge, group move)', async () => {
      const group = await service.createGroup(ownerA, 'Member');
      const created = await service.upsertContact(ownerA, {
        name: 'Budi',
        phone: '6281234567890',
        variables: { var1: 'satu' },
      });
      expect(created.groupId).toBeNull();

      const updated = await service.upsertContact(ownerA, {
        name: 'Budi S',
        phone: '6281234567890',
        variables: { var2: 'dua' },
        groupId: group.id,
      });
      expect(updated.id).toBe(created.id);
      expect(updated.name).toBe('Budi S');
      expect(updated.variables).toEqual({ var1: 'satu', var2: 'dua' });
      expect(updated.groupId).toBe(group.id);
    });

    it('keeps the stored name when no name is supplied and scopes by owner', async () => {
      await service.upsertContact(ownerA, { name: 'Budi', phone: '6281234567890' });
      const updated = await service.upsertContact(ownerA, { phone: '6281234567890', variables: { var1: 'x' } });
      expect(updated.name).toBe('Budi');

      await expect(service.findContactByPhone(ownerA, '6281234567890')).resolves.toMatchObject({ name: 'Budi' });
      await expect(service.findContactByPhone(ownerB, '6281234567890')).resolves.toBeNull();
      await expect(service.findContactByPhone(ownerA, '628999')).resolves.toBeNull();
    });

    it('rejects an invisible group', async () => {
      const group = await service.createGroup(ownerA, 'Member');
      await expect(service.upsertContact(ownerB, { phone: '6281234567890', groupId: group.id })).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('importFromWhatsApp', () => {
    const waContact = (overrides: Partial<Contact>): Contact => ({
      id: '6281234567890@c.us',
      number: '6281234567890',
      isMyContact: true,
      isBlocked: false,
      ...overrides,
    });

    it('imports address-book contacts, dedupes, and reports created/skipped/total', async () => {
      await service.createContacts(ownerA, [{ name: 'Budi Lama', phone: '081234567890' }]);
      waContacts.getAllContacts.mockResolvedValue([
        waContact({ id: '6281234567890@c.us', name: 'Budi Baru', number: '6281234567890' }), // already stored → skip
        waContact({ id: '6281234567890@s.whatsapp.net', name: 'Budi Dupe', number: '6281234567890' }), // payload dupe → skip
        waContact({ id: '6282198765432@c.us', pushName: 'Siti R', number: '6282198765432' }), // created, pushName
        waContact({ id: '6285712345678@c.us', name: 'Agus', number: '6285712345678' }), // created
        waContact({ id: '6289999999999@c.us', name: 'Stranger', number: '6289999999999', isMyContact: false }),
        waContact({ id: '123456@lid', name: 'Lid Only', number: '' }), // no dialable number → skip
      ]);

      const result = await service.importFromWhatsApp(ownerA, 'sess-1');
      expect(result).toEqual({ created: 2, skipped: 3, total: 5, sessionName: 'Main Device' });

      const { data, total } = await service.listContacts(ownerA, { limit: 50 });
      expect(total).toBe(3);
      const byPhone = new Map(data.map(c => [c.phone, c.name]));
      expect(byPhone.get('6281234567890')).toBe('Budi Lama'); // never overwritten
      expect(byPhone.get('6282198765432')).toBe('Siti R');
      expect(byPhone.get('6285712345678')).toBe('Agus');
      expect(byPhone.has('6289999999999')).toBe(false); // non-address-book contact excluded
      const agus = data.find(c => c.phone === '6285712345678');
      expect(agus?.variables).toEqual({ waSource: 'Main Device' }); // origin marker names the source session
    });

    it('falls back to the number as name and keeps foreign numbers unprefixed', async () => {
      waContacts.getAllContacts.mockResolvedValue([waContact({ id: '14155551234@c.us', number: '14155551234' })]);
      const result = await service.importFromWhatsApp(ownerA, 'sess-1');
      expect(result).toEqual({ created: 1, skipped: 0, total: 1, sessionName: 'Main Device' });
      const stored = await service.findContactByPhone(ownerA, '14155551234');
      expect(stored?.name).toBe('14155551234');
    });

    it('dedupes per owner: the same number imports again for another owner', async () => {
      waContacts.getAllContacts.mockResolvedValue([waContact({ name: 'Budi' })]);
      await expect(service.importFromWhatsApp(ownerA, 'sess-1')).resolves.toEqual({
        created: 1,
        skipped: 0,
        total: 1,
        sessionName: 'Main Device',
      });
      await expect(service.importFromWhatsApp(ownerB, 'sess-1')).resolves.toEqual({
        created: 1,
        skipped: 0,
        total: 1,
        sessionName: 'Main Device',
      });
      await expect(service.importFromWhatsApp(ownerA, 'sess-1')).resolves.toEqual({
        created: 0,
        skipped: 1,
        total: 1,
        sessionName: 'Main Device',
      });
    });

    it('imports only the chosen session contacts when two sessions have different address books', async () => {
      sessions.findOne.mockImplementation((id: string) =>
        Promise.resolve({ id, name: id === 'sess-2' ? 'Backup Device' : 'Main Device', status: SessionStatus.READY }),
      );
      waContacts.getAllContacts.mockImplementation((id: string) =>
        Promise.resolve(
          id === 'sess-2'
            ? [waContact({ id: '6283333333333@c.us', name: 'Backup Only', number: '6283333333333' })]
            : [waContact({ id: '6281234567890@c.us', name: 'Main Only', number: '6281234567890' })],
        ),
      );

      const result = await service.importFromWhatsApp(ownerA, 'sess-2');
      expect(result).toEqual({ created: 1, skipped: 0, total: 1, sessionName: 'Backup Device' });
      expect(waContacts.getAllContacts).toHaveBeenCalledTimes(1);
      expect(waContacts.getAllContacts).toHaveBeenCalledWith('sess-2');

      const { data } = await service.listContacts(ownerA, { limit: 50 });
      expect(data.map(c => c.phone)).toEqual(['6283333333333']); // sess-1 contact never entered
      expect(data[0].variables).toEqual({ waSource: 'Backup Device' });
    });

    it('rejects a session that is not connected with 409 and reads no contacts', async () => {
      sessions.findOne.mockResolvedValue({ id: 'sess-1', status: SessionStatus.DISCONNECTED });
      await expect(service.importFromWhatsApp(ownerA, 'sess-1')).rejects.toBeInstanceOf(ConflictException);
      expect(waContacts.getAllContacts).not.toHaveBeenCalled();
    });

    it('maps a missing session to 400', async () => {
      sessions.findOne.mockRejectedValue(new NotFoundException("Session with id 'ghost' not found"));
      await expect(service.importFromWhatsApp(ownerA, 'ghost')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a session outside the caller fence with 403', async () => {
      const scoped: ActorContext = { ownerId: 'user-a', isAdmin: false, allowedSessions: ['other'] };
      await expect(service.importFromWhatsApp(scoped, 'sess-1')).rejects.toBeInstanceOf(ForbiddenException);
      expect(waContacts.getAllContacts).not.toHaveBeenCalled();
    });

    it('maps a ready-status session with no live engine to 409', async () => {
      waContacts.getAllContacts.mockRejectedValue(new BadRequestException('Session is not started'));
      await expect(service.importFromWhatsApp(ownerA, 'sess-1')).rejects.toBeInstanceOf(ConflictException);
    });
  });
});
