namespace Inventory.Api.Data;

/// <summary>Unit-of-work style repository. Registered as SCOPED (one instance per HTTP request), like a DbContext.</summary>
public interface IItemRepository
{
    IReadOnlyList<Item> All();
    Item? Find(int id);
    bool ExistsByName(string name);
    Item Add(string name);
    void Remove(int id);
}

public sealed class ItemRepository(ItemDatabase db) : IItemRepository, IDisposable
{
    bool _disposed;

    public IReadOnlyList<Item> All() { Guard(); return db.Items.Values.OrderBy(i => i.Id).ToList(); }

    public Item? Find(int id) { Guard(); return db.Items.GetValueOrDefault(id); }

    public bool ExistsByName(string name)
    {
        Guard();
        return db.Items.Values.Any(i => string.Equals(i.Name, name, StringComparison.OrdinalIgnoreCase));
    }

    public Item Add(string name)
    {
        Guard();
        var item = new Item { Id = db.NextId(), Name = name };
        db.Items[item.Id] = item;
        return item;
    }

    public void Remove(int id) { Guard(); db.Items.TryRemove(id, out _); }

    public void Dispose() => _disposed = true;

    void Guard() => ObjectDisposedException.ThrowIf(_disposed, this);
}
