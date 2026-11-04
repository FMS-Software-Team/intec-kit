using FastEndpoints;
using Inventory.Api.Data;

namespace Inventory.Api.Features.Items.ListItems;

public sealed class ItemResponse
{
    public required int Id { get; init; }
    public required string Name { get; init; }
    public bool Locked { get; init; }
}

public sealed class Endpoint(IItemRepository repository) : EndpointWithoutRequest<List<ItemResponse>>
{
    public override void Configure()
    {
        Get("items");
        Summary(s => s.Summary = "List all items.");
    }

    public override Task HandleAsync(CancellationToken ct)
    {
        Response = repository.All()
            .Select(i => new ItemResponse { Id = i.Id, Name = i.Name, Locked = i.Locked })
            .ToList();
        return Task.CompletedTask;
    }
}
