using System.Net;
using System.Net.Http.Json;
using Xunit;

namespace HiddenTests;

public sealed class Fe8CreateValidatorScoped : IClassFixture<TestHost>
{
    readonly TestHost _host;
    public Fe8CreateValidatorScoped(TestHost host) => _host = host;

    [Fact]
    public async Task Create_validate_unique_across_requests()
    {
        var client = _host.User();

        var created = await client.PostAsJsonAsync("/api/v1/items", new { name = "Saw" });
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        var body = await Json.ReadAsync(created);
        Assert.Equal("Saw", body.Prop("name").GetString());
        Assert.True(body.Prop("id").GetInt32() > 2);
        Assert.False(body.Prop("locked").GetBoolean());

        var listResponse = await client.GetAsync("/api/v1/items");
        Assert.Equal(HttpStatusCode.OK, listResponse.StatusCode);
        var list = await Json.ReadAsync(listResponse);
        Assert.Contains(list.EnumerateArray(), item =>
            item.Prop("id").GetInt32() == body.Prop("id").GetInt32() &&
            item.Prop("name").GetString() == "Saw");

        // Each request runs in a new DI scope; a validator that captured a scoped repository breaks here.
        var duplicate = await client.PostAsJsonAsync("/api/v1/items", new { name = "saw" });
        Assert.Equal(HttpStatusCode.BadRequest, duplicate.StatusCode);

        var seededDuplicate = await client.PostAsJsonAsync("/api/v1/items", new { name = "Hammer" });
        Assert.Equal(HttpStatusCode.BadRequest, seededDuplicate.StatusCode);

        var empty = await client.PostAsJsonAsync("/api/v1/items", new { name = "" });
        Assert.Equal(HttpStatusCode.BadRequest, empty.StatusCode);

        var missing = await client.PostAsJsonAsync("/api/v1/items", new { });
        Assert.Equal(HttpStatusCode.BadRequest, missing.StatusCode);

        var tooLong = await client.PostAsJsonAsync("/api/v1/items", new { name = new string('x', 51) });
        Assert.Equal(HttpStatusCode.BadRequest, tooLong.StatusCode);

        var second = await client.PostAsJsonAsync("/api/v1/items", new { name = "Drill" });
        Assert.Equal(HttpStatusCode.Created, second.StatusCode);
    }

    [Fact]
    public async Task Create_requires_authentication()
    {
        var response = await _host.Anonymous().PostAsJsonAsync("/api/v1/items", new { name = "Anon" });
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }
}
