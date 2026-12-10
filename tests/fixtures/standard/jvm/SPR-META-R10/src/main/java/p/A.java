package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a")
public class A {
  @ApiGet public String none() { return ""; }
  @ApiGet("/x") public String x() { return ""; }
  @ApiGet(mapping = "/y") public String y() { return ""; }
  @ApiGet(path = "/z") public String z() { return ""; }
}
