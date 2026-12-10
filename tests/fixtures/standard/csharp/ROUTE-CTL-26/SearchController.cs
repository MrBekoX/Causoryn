using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class SearchController : ControllerBase
{
    [HttpGet("by-name/{name}")] public IActionResult Find(string name) => Ok();
    [HttpGet("by-id/{id:int}")] public IActionResult Find(int id) => Ok();
}
