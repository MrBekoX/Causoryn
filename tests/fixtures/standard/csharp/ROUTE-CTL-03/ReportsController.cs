using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]/[action]")]
public class ReportsController : ControllerBase
{
    [HttpGet] public IActionResult Daily() => Ok();
    [HttpPost] public IActionResult Rebuild() => Ok();
}
