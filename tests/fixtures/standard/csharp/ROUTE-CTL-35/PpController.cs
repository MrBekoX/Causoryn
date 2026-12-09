using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class PpController : ControllerBase
{
#if NET10_0_OR_GREATER
    [HttpGet("modern")] public IActionResult Modern() => Ok();
#else
    [HttpGet("legacy")] public IActionResult Legacy() => Ok();
#endif
}
