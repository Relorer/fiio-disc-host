typedef void (*init_function)(int, char **, char **);

extern init_function __init_array_start[];
extern init_function __init_array_end[];

void *__dso_handle = &__dso_handle;

void disc_init(int argc, char **argv, char **envp)
{
    for (init_function *init = __init_array_start; init < __init_array_end; ++init)
        (*init)(argc, argv, envp);
}
