using System.Collections.Concurrent;

namespace Inventory.Api.Data;

/// <summary>In-memory store shared by the whole process (stands in for the real database).</summary>
public sealed class ItemDatabase
{
    int _nextId = 2;

    public ConcurrentDictionary<int, Item> Items { get; } = new()
    {
        [1] = new Item { Id = 1, Name = "Hammer" },
        [2] = new Item { Id = 2, Name = "Wrench", Locked = true }
    };

    public int NextId() => Interlocked.Increment(ref _nextId);
}
