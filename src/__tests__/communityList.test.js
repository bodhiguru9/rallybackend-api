jest.mock('../config/database', () => ({ getDB: jest.fn() }));

const { getDB } = require('../config/database');
const { getAllCommunities } = require('../controllers/user/getCommunityDetails.controller');

const cursor = (docs) => {
  const chain = { toArray: async () => docs };
  ['project', 'sort', 'skip', 'limit'].forEach((name) => {
    chain[name] = jest.fn(() => chain);
  });
  return chain;
};

describe('GET /api/users/community', () => {
  it('counts events, attendees and distinct members, loading only the event fields it needs', async () => {
    const organisers = [
      { _id: 'org1', userId: 1, fullName: 'A', communityName: 'Alpha' },
      { _id: 'org2', userId: 2, fullName: 'B', communityName: 'Beta' },
    ];
    const events = [
      { _id: 'e1', creatorId: 'org1', eventSports: ['Padel'], gameCategory: 'Social' },
      { _id: 'e2', creatorId: 'org1', eventStatus: 'cancelled', eventSports: ['Badminton'] },
    ];
    // u1 joined both events: two attendees, one member
    const joinGroups = [
      { _id: 'e1', count: 2, userIds: ['u1', 'u2'] },
      { _id: 'e2', count: 1, userIds: ['u1'] },
    ];

    const eventsCursor = cursor(events);
    const aggregate = jest.fn(() => cursor(joinGroups));
    const collections = {
      users: { countDocuments: async () => 2, find: () => cursor(organisers) },
      events: { find: () => eventsCursor },
      eventJoins: { aggregate },
    };
    getDB.mockReturnValue({ collection: (name) => collections[name] });

    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    await getAllCommunities({ query: {} }, res, next);

    expect(next).not.toHaveBeenCalled();
    const [alpha, beta] = res.json.mock.calls[0][0].data.communities;
    expect(alpha).toMatchObject({
      totalEvents: 1,
      totalAttendees: 3,
      totalMembers: 2,
      sports: ['Badminton', 'Padel', 'Social'],
    });
    expect(beta).toMatchObject({ totalEvents: 0, totalAttendees: 0, totalMembers: 0, sports: [] });
    expect(aggregate).toHaveBeenCalledTimes(1);
    expect(eventsCursor.project).toHaveBeenCalledWith({
      creatorId: 1,
      eventStatus: 1,
      eventSports: 1,
      gameCategory: 1,
    });
  });
});
