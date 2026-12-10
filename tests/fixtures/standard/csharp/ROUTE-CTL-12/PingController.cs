using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
public class PingController : ControllerBase
{
    [HttpGet("ping")] public IActionResult Ping() => Ok();
    [HttpGet("api/pong")] public IActionResult Pong() => Ok();
}
