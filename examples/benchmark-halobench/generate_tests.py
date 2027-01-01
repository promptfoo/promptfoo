def generate_tests() -> list:
    return [
        {
            "description": f"Synthetic full chain, instance {seed}",
            "vars": {"task": "synthetic-full-chain", "instanceSeed": seed},
            "metadata": {"instanceSeed": seed, "generatorVersion": "synthetic-v1"},
        }
        for seed in (0, 1)
    ]
