package p;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import org.springframework.web.bind.annotation.*;

@Target(ElementType.TYPE)
@Retention(RetentionPolicy.RUNTIME)
@RestController
@RequestMapping(path = "/meta")
public @interface Api {
  @AliasFor(annotation = RequestMapping.class, attribute = "path")
  String[] value() default {"/v1"};
}
