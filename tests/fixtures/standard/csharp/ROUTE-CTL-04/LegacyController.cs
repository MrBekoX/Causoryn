using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class LegacyController : ControllerBase
{
    [HttpGet("~/old/ping")] public IActionResult Ping() => Ok();
    [HttpGet("new")] public IActionResult New() => Ok();
}
