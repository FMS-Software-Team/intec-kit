using System.Net;
using System.Net.Http.Json;
using Xunit;

namespace HiddenTests;

public sealed class Fe8UpdateRequiredRoute : IClassFixture<TestHost>
{
    readonly TestHost _host;
    public Fe8UpdateRequiredRoute(TestHost host) => _host = host;

    [Fact]
    public async Task Rename_binds_route_id_and_body_name()
    {
        var client = _host.User();
        var response = await client.PutAsJsonAsync("/api/v1/items/1", new { name = "Mallet" });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await Json.ReadAsync(response);
        Assert.Equal(1, body.Prop("id").GetInt32());
        Assert.Equal("Mallet", body.Prop("name").GetString());

        var list = await Json.ReadAsync(await client.GetAsync("/api/v1/items"));
        Assert.Contains(list.EnumerateArray(), i => i.Prop("id").GetInt32() == 1 && i.Prop("name").GetString() == "Mallet");
    }

    [Fact]
    public async Task Rename_missing_item_is_404()
    {
        var response = await _host.User().PutAsJsonAsync("/api/v1/items/999", new { name = "Ghost" });
        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }

    [Fact]
    public async Task Rename_rejects_empty_name()
    {
        var response = await _host.User().PutAsJsonAsync("/api/v1/items/1", new { name = "" });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task Rename_requires_authentication()
    {
        var response = await _host.Anonymous().PutAsJsonAsync("/api/v1/items/1", new { name = "Anon" });
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }
}
