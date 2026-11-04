using System.Net;
using Xunit;

namespace HiddenTests;

public sealed class Fe8PublicConfig : IClassFixture<TestHost>
{
    readonly TestHost _host;
    public Fe8PublicConfig(TestHost host) => _host = host;

    [Fact]
    public async Task Config_is_public()
    {
        var response = await _host.Anonymous().GetAsync("/api/v1/system-config");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await Json.ReadAsync(response);
        Assert.Equal("Inventory", body.Prop("appName").GetString());
        Assert.Equal(50, body.Prop("maxItemNameLength").GetInt32());
    }

    [Fact]
    public async Task Other_endpoints_stay_protected()
    {
        var response = await _host.Anonymous().GetAsync("/api/v1/items");
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }
}
