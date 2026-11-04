using System.Net;
using Xunit;

namespace HiddenTests;

public sealed class Fe5LegacyGetById : IClassFixture<TestHost>
{
    readonly TestHost _host;
    public Fe5LegacyGetById(TestHost host) => _host = host;

    [Fact]
    public async Task Existing_item_is_returned()
    {
        var response = await _host.User().GetAsync("/api/items/2");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await Json.ReadAsync(response);
        Assert.Equal(2, body.Prop("id").GetInt32());
        Assert.Equal("Wrench", body.Prop("name").GetString());
        Assert.True(body.Prop("locked").GetBoolean());
    }

    [Fact]
    public async Task Missing_item_is_404()
    {
        var response = await _host.User().GetAsync("/api/items/999");
        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }

    [Theory]
    [InlineData("/api/items")]
    [InlineData("/api/items/2")]
    public async Task Item_routes_require_authentication(string route)
    {
        var response = await _host.Anonymous().GetAsync(route);
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Existing_list_route_is_preserved()
    {
        var response = await _host.User().GetAsync("/api/items");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var list = await Json.ReadAsync(response);
        Assert.Contains(list.EnumerateArray(), item =>
            item.Prop("id").GetInt32() == 1 && item.Prop("name").GetString() == "Hammer");
    }
}
