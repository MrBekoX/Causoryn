using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
[Route("api/v2/[controller]")]
public class MultiController : ControllerBase
{
    [HttpGet("{id}")] public IActionResult Get(int id) => Ok();
}

[ApiController]
[Route("/abs/[controller]")]
public class AbsController : ControllerBase
{
    [HttpGet("x")] public IActionResult X() => Ok();
}
