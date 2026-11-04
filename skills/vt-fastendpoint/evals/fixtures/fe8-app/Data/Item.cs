namespace Inventory.Api.Data;

public sealed class Item
{
    public required int Id { get; init; }
    public required string Name { get; set; }
    public bool Locked { get; set; }
}
