//! RSA public-key operations for the metadata signature and the CNT key wraps.
//!
//! Off-console only one operation is needed: PKCS#1 v1.5 *encryption* under a big-endian
//! modulus with the universal exponent 65537. The padding is deterministic, so a given
//! input always produces the same block.
//!
//! Arithmetic is schoolbook over 64-bit limbs with modular double-and-add, which is more
//! than fast enough for a handful of 3072-bit operations per package.

use std::cmp::Ordering;

/// The public exponent every PKG key uses.
pub const E: u64 = 65537;

type Limbs = Vec<u64>;

fn from_be(bytes: &[u8]) -> Limbs {
    let mut out = Vec::with_capacity(bytes.len().div_ceil(8));
    for chunk in bytes.rchunks(8) {
        let mut limb = [0u8; 8];
        limb[8 - chunk.len()..].copy_from_slice(chunk);
        out.push(u64::from_be_bytes(limb));
    }
    out
}

fn to_be(limbs: &[u64], len: usize) -> Vec<u8> {
    let mut out = vec![0u8; len];
    for (i, limb) in limbs.iter().enumerate().take(len.div_ceil(8)) {
        let start = len - (i + 1) * 8;
        out[start..start + 8].copy_from_slice(&limb.to_be_bytes());
    }
    out
}

/// `a` versus `b`, both padded to the same length.
fn cmp(a: &[u64], b: &[u64]) -> Ordering {
    for i in (0..a.len().max(b.len())).rev() {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        match x.cmp(&y) {
            Ordering::Equal => continue,
            other => return other,
        }
    }
    Ordering::Equal
}

/// `a - b` in place; `a` must be at least `b`.
fn sub_assign(a: &mut [u64], b: &[u64]) {
    let mut borrow = 0u64;
    for (x, y) in a.iter_mut().zip(b) {
        let (diff, b1) = x.overflowing_sub(*y);
        let (diff, b2) = diff.overflowing_sub(borrow);
        *x = diff;
        borrow = u64::from(b1 || b2);
    }
}

/// `a + b` mod `n`; `a` and `b` hold `n.len()` limbs.
fn add_mod(a: &Limbs, b: &Limbs, n: &Limbs) -> Limbs {
    let mut out = vec![0u64; n.len()];
    let mut carry = 0u64;
    for ((slot, x), y) in out.iter_mut().zip(a).zip(b) {
        let sum = *x as u128 + *y as u128 + carry as u128;
        *slot = sum as u64;
        carry = (sum >> 64) as u64;
    }
    if carry != 0 || cmp(&out, n) != Ordering::Less {
        sub_assign(&mut out, n);
    }
    out
}

/// `2a` mod `n`.
fn double_mod(a: &Limbs, n: &Limbs) -> Limbs {
    add_mod(a, a, n)
}

/// `a * b` mod `n` by double-and-add over the bits of `b`.
fn mul_mod(a: &Limbs, b: &Limbs, n: &Limbs) -> Limbs {
    let mut acc = vec![0u64; n.len()];
    for limb in b.iter().rev() {
        for bit in (0..64).rev() {
            acc = double_mod(&acc, n);
            if (limb >> bit) & 1 == 1 {
                acc = add_mod(&acc, a, n);
            }
        }
    }
    acc
}

/// `base^exp` mod `n`.
fn pow_mod(base: &Limbs, exp: u64, n: &Limbs) -> Limbs {
    let mut acc = vec![0u64; n.len()];
    acc[0] = 1;
    for bit in (0..64 - exp.leading_zeros()).rev() {
        acc = mul_mod(&acc, &acc, n);
        if (exp >> bit) & 1 == 1 {
            acc = mul_mod(&acc, base, n);
        }
    }
    acc
}

/// PKCS#1 v1.5 encryption of `message` under a big-endian modulus, exponent 65537.
///
/// The block is `00 02 <nonzero padding> 00 || message` — the *encryption* padding (EME-PKCS1-v1_5),
/// which is what these fields are: a console decrypts them with the private half. The signature
/// padding (`00 01 FF..FF 00`) makes a strict decryptor reject the block outright, which is how
/// the console answered our earlier packages. The padding is deterministic, so that an
/// identically built package is byte-identical: the one Publishing Tools 2.79 and
/// LibProsperoPkg derive, as the PS4 writer already does (see
/// [`crate::ps4_pkg_write::mt_padding`]). Both It Takes Two's and Uncharted's container
/// signatures, as Publishing Tools 2.79 wrote them, decrypt to exactly this padding, and a
/// verifier that re-derives it (an independent fPKG verifier) accepts the signature.
pub fn pkcs1_encrypt(modulus_be: &[u8], message: &[u8]) -> Vec<u8> {
    let k = modulus_be.len();
    assert!(k >= 11, "modulus too small");
    assert!(message.len() + 11 <= k, "message too long for the modulus");
    let mut block = vec![0u8; k];
    block[1] = 0x02;
    let pad = crate::ps4_pkg_write::mt_padding(modulus_be, message, k - message.len() - 3);
    block[2..2 + pad.len()].copy_from_slice(&pad);
    block[k - message.len()..].copy_from_slice(message);
    let n = from_be(modulus_be);
    let c = pow_mod(&from_be(&block), E, &n);
    to_be(&c, k)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    /// Vectors computed with Python's `pow(m, 65537, n)` over the same modulus, the padding by
    /// a Python port of the rule checked against Publishing Tools 2.79's two packages, so the
    /// limb arithmetic and the padding are each checked against an independent implementation.
    #[test]
    fn pkcs1_encrypt_matches_reference_vectors() {
        let digest: Vec<u8> = (0..32).collect();
        assert_eq!(
            hex(&pkcs1_encrypt(&keys::METADATA_MODULUS, &digest)),
            "a5ddfa4760932af906ca4a6a00998c2747c6a1932d5799d7b8783c5aca800fc1fe23ad775796a138b2324a57689f1bd17a00339e641faffa22dce2e922d602caa67e57f23b2fb4c4c2f3ceb005131f3e159da55a20d012d8006bb08c765eeca279ed77dd459291fc271aebb729a1c0cdd73fa30a1ecde3f18d02a992e405bcbcf423ce260651db7a682da79b8338ca3b8ca127f420c5455286a441573cbcce9f9f8369f9d2193609e6149e2e2a000db7acfb086c443ec128a794fb3070ae479a656d52001c98b81bf943ec826d446846a561c90db1c46b91f92b8bc6e2b943c65b27ec7ffa5e9d792371eafb9a0c85627f8709db78193ff23055f7a44c1d1c527a99ec70f07eba9de49c2484f7750c553d6fac99ae3f2ce814ff79fd873d9346148af1f8fa82c17e6f0d93cc39eaf122a5d5fc787ba4c6053184c74b9b68b9540bfe690737d8e63c6a683433c29641ead0206f9d9492a29d979315053478bcb57f44bd4203e1e1f773a649a82927c584b155a992d4516cc54dadc06da45a0cbb"
        );
        assert_eq!(
            hex(&pkcs1_encrypt(&keys::METADATA_MODULUS, b"0123456789abcdef")),
            "a5ceef8e327d63fca351dd060ce04c53f059f7a47e38c33ee8aeec49ec2a370e14dbc37cd56abcb8a39827cb9f02d66254bf91f6fb2e68be20a53bcffd19458c32ea7a3af0f376fd5ad8c1abf17815ba1cba631182a2b7eb3c95902a4a32c7dedc6c2638b043161807f28f850bf81874639da622d2042841175e66f9d55a0066b157b665f1faa06c0735046ba9ff979b9064f5f26af23b913091f3c4f5cc589619f8dbccf04f3f5525fe659ce1387a8d63dec2d5006c209c2414810c76d3648f5cbabc371c825c478b1970bdb42b38b889c579ca74557936d24ce2d824b983dab06f93e70982ea75b1c86a10eb185dab671de5eabd9a3919b953ca0ceb15350398ea30f9723b320a81c8686ed8df05e4fbb28bf98fc25f58c8c0dccb86eb5e8f0f3f807991f00ce8813978172f893d1679c88297f918c6712ee27f5035a7f7a4ea64d75017ddb276b9bc08f83966ad8aac24cd9835925c27e6d6830f8643b56be89ae81da0cd5d7b68771a8cdb43d2d5e9c905753714e7d75b21a740aa744373"
        );
    }

    #[test]
    fn block_has_the_pkcs1_shape() {
        let c = pkcs1_encrypt(&keys::MOUNT_IMAGE_MODULUS, &[0u8; 32]);
        assert_eq!(c.len(), 384);
        assert_ne!(c, vec![0u8; 384]);
    }
}
