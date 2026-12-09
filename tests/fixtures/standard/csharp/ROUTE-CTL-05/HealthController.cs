using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class HealthController : ControllerBase
{
    [HttpGet("/health")] public IActionResult Health() => Ok();
    [HttpGet("/")] public IActionResult Root() => Ok();
    [HttpGet("detail")] public IActionResult Detail() => Ok();
}
