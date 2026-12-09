using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
public partial class PartsController : ControllerBase
{
    [HttpGet("one")] public IActionResult One() => Ok();
}
