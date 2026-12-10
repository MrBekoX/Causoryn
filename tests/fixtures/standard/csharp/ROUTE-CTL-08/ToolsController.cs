using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class ToolsController : ControllerBase
{
    [HttpGet("visible")] public IActionResult Visible() => Ok();
    [NonAction]
    [HttpGet("hidden")]
    public IActionResult Hidden() => Ok();
}
