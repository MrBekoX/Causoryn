using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class BarController : ControllerBase
{
    [Route("a")]
    [HttpGet("b")]
    public IActionResult Get() => Ok();
}
