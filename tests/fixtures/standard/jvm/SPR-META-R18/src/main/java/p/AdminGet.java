package p;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import org.springframework.web.bind.annotation.*;

@Target(ElementType.METHOD)
@Retention(RetentionPolicy.RUNTIME)
@JsonGet("/fixed")
public @interface AdminGet {
  @AliasFor(annotation = JsonGet.class, attribute = "value")
  String[] value() default {};

  @AliasFor(annotation = JsonGet.class, attribute = "path")
  String[] path() default {};
}
