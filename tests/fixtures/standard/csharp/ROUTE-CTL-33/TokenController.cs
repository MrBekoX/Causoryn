using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api")]
public class TokenController : ControllerBase
{
    [HttpGet("[controller]/[action]")] public IActionResult Show() => Ok();
}
