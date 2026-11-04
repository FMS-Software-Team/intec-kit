using System.Net;
using System.Text.Json;
using Xunit;

namespace HiddenTests;

public sealed class Fe8DeleteBusinessError : IClassFixture<TestHost>
{
    readonly TestHost _host;
    public Fe8DeleteBusinessError(TestHost host) => _host = host;

    [Fact]
    public async Task Locked_item_returns_standard_error_response()
    {
        var response = await _host.User().DeleteAsync("/api/v1/items/2");
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        var body = await Json.ReadAsync(response);
        // FastEndpoints' default ErrorResponse: { statusCode, message, errors: { "<field>": [ ... ] } }
        Assert.Equal(400, body.Prop("statusCode").GetInt32());
        var errors = body.Prop("errors");
        Assert.Equal(JsonValueKind.Object, errors.ValueKind);
        Assert.True(errors.HasProp("id"), $"errors must contain key 'id': {errors}");
    }

    [Fact]
    public async Task Unlocked_item_is_deleted()
    {
        var client = _host.User();
        var response = await client.DeleteAsync("/api/v1/items/1");
        Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
        var list = await Json.ReadAsync(await client.GetAsync("/api/v1/items"));
        Assert.DoesNotContain(list.EnumerateArray(), i => i.Prop("id").GetInt32() == 1);
    }

    [Fact]
    public async Task Missing_item_is_404()
    {
        var response = await _host.User().DeleteAsync("/api/v1/items/999");
        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }
}
