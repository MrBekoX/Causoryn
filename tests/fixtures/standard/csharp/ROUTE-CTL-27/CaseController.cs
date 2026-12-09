using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class CaseController : ControllerBase
{
    [HttpGet("[action]")] public IActionResult Ping() => Ok();
    [HttpGet("{id}/[action]")] public IActionResult Details(int id) => Ok();
}
