using System.Net;
using System.Net.Http.Json;
using Xunit;

namespace HiddenTests;

public sealed class Fe5LegacyCreate : IClassFixture<TestHost>
{
    readonly TestHost _host;
    public Fe5LegacyCreate(TestHost host) => _host = host;

    [Fact]
    public async Task Create_returns_201_with_body()
    {
        var client = _host.User();
        var response = await client.PostAsJsonAsync("/api/items", new { name = "Saw" });
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        var body = await Json.ReadAsync(response);
        Assert.Equal("Saw", body.Prop("name").GetString());
        Assert.True(body.Prop("id").GetInt32() > 2);

        var list = await Json.ReadAsync(await client.GetAsync("/api/items"));
        Assert.Contains(list.EnumerateArray(), i => i.Prop("name").GetString() == "Saw");
    }

    [Fact]
    public async Task Duplicate_name_is_rejected_with_400()
    {
        var response = await _host.User().PostAsJsonAsync("/api/items", new { name = "Hammer" });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }
}
