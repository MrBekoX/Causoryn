using Microsoft.AspNetCore.Mvc;
namespace Shop;

[ApiController]
[Route("api/[controller]")]
public class MixedController : ControllerBase
{
    [HttpPost] public IActionResult Post() => Ok();
}
